// `apply` — reconstruct this machine from the env repo. The return half of `push`.
// Order is pull -> plan -> execute -> record (ARCHITECTURE §3). Additive: it installs and
// updates, it never removes. Removal is `--prune`, which is not on this path.
import {
  ExitCode,
  resolveStorePaths,
  store,
  lockfile,
  applyPlan,
  packages,
  git,
  repo,
  config,
  manifest,
  mutex,
  type Op,
  type ResultManifest,
} from "@agentbase/core";
import { confirmMachine, type Ask } from "../confirm.js";

export interface ApplyOptions {
  dryRun?: boolean;
  /** carry out the lock's pending deletions on this machine. The only destructive path. */
  prune?: boolean;
  /** the machine's own name, scripted form of the typed confirmation. */
  confirm?: string;
}

/**
 * The two shell-outs, injectable for the same reason `log` is: a test must never be able to
 * run `claude plugin install` for real. The sandbox only redirects HOME for agentbase's own
 * path resolution — a child process would still install against the developer's machine.
 */
export interface PackageRunner {
  ensureMarketplace(fetchUrl: string): Promise<void>;
  installPlugin(id: string): Promise<void>;
}

export async function apply(
  opts: ApplyOptions = {},
  log = console.log,
  pkg: PackageRunner = packages,
  ask?: Ask,
): Promise<number> {
  const paths = resolveStorePaths();
  const cfg = config.read(paths);
  if (!cfg) {
    process.stderr.write("not initialised on this machine — run: agentbase init --repo <url>\n");
    return ExitCode.Error;
  }

  return mutex.withLock(paths.mutexPath, async () => {
    // 1. ff-only: a diverged remote means two machines wrote, and that is interactive work.
    //    Halt before touching anything — a partial apply from a stale lock is worse than none.
    const pulled = await git.pullFfOnly(cfg.repoPath);
    if (pulled.code !== 0) {
      process.stderr.write(
        `remote could not be fast-forwarded — nothing was applied:\n${pulled.stderr.trim()}\n\n` +
          `resolve interactively: agentbase sync\n`,
      );
      return ExitCode.Conflict;
    }
    log(`pull    origin ${await git.head(cfg.repoPath)}`);

    const raw = repo.readLock(cfg.repoPath);
    if (!raw) {
      process.stderr.write("the env repo holds no lock yet — run `agentbase push` on a machine first\n");
      return ExitCode.Error;
    }
    const lock = lockfile.parse(raw);

    // 2. read the destination once, then plan purely.
    const baselines = manifest.baselines(paths);
    const ops = applyPlan.computePlan({
      refs: lock.skills,
      dest: store.readDestination(paths, lock.skills, baselines),
      repoSkills: new Set(repo.listSkills(cfg.repoPath)),
    });

    const counts = tally(ops);
    log(`plan    ${counts.line}`);

    // 2b. the package reconciler plans off the same lock. Computed before the dry-run exit so
    //     `--dry-run` reports both halves, not just the skills.
    const pluginOps = applyPlan.computePluginPlan({
      marketplaces: lock.marketplaces,
      plugins: lock.plugins,
      haveMarketplaces: new Set(store.readMarketplaces(paths).map((m) => m.name)),
      havePlugins: new Set(store.readPlugins(paths).map((p) => `${p.name}@${p.marketplace}`)),
    });
    const missingMkt = pluginOps.filter((o) => o.kind === "marketplace").length;
    const missingPlugins = pluginOps.length - missingMkt;
    log(
      `pkg     ${pluginOps.length === 0 ? "nothing to do" : `${missingMkt} marketplace · ${missingPlugins} plugin`}`,
    );

    // 2c. deletions another machine published, still present here. Reported on every run and
    //     carried out on none of them: `--prune` is the only path that removes, so a hook-fired
    //     apply stays additive whatever the lock says. → ARCHITECTURE Constraints
    //     Two filters, both load-bearing. Presence is `store.skillPresent`, not `readSkills`,
    //     whose `isDirectory()` answers false for a symlinked entry — such a skill could be
    //     neither removed nor reported. And a name held WITHOUT a baseline is not the thing that
    //     was deleted, it is new content under a reused name: the rule `mergeUnion` already
    //     applies at push time, so `apply --prune` destroyed exactly what `push` would have
    //     republished. → LOG#^review-block-on-removal
    const pending = lock.deletions.filter(
      (d) => store.skillPresent(d.name, paths) && baselines[d.name] !== undefined,
    );
    if (pending.length > 0) {
      log(
        `prune   ${pending.length} pending${opts.prune ? "" : " — remove them with: agentbase apply --prune"}`,
      );
    }

    if (opts.dryRun) {
      if (ops.length > 0) log(applyPlan.render(ops));
      for (const o of pluginOps) log(`+ ${o.kind.padEnd(11)} ${o.name}`);
      for (const d of pending) log(`- skill       ${d.name}  (deleted on ${d.by})`);
      return ops.length + pluginOps.length + pending.length > 0 ? ExitCode.Drift : ExitCode.Clean;
    }

    // Confirmed before any write, and a refusal abandons the whole run rather than silently
    // doing the additive half: `apply --prune` was asked for as one action.
    const pruning: string[] = [];
    const pruneFlagged: string[] = [];
    const pruneFailed: { name: string; error: string }[] = [];
    if (opts.prune && pending.length > 0) {
      for (const d of pending) log(`        - ${d.name}  (deleted on ${d.by})`);
      if (!(await confirmMachine(cfg.machineId, opts.confirm, ask))) {
        process.stderr.write("not confirmed — nothing was removed and nothing was applied\n");
        return ExitCode.Conflict;
      }
      // Wrapped like every other write in this file. Unwrapped, an `rmSync` throw mid-loop
      // (EPERM, EBUSY, a foreign mount) escaped through the mutex before the manifest was
      // written, leaving the bytes gone and the baselines still naming them: unrepublishable,
      // and invisible to every command because `readDestination` skips absent names. Only a
      // hand-edit of `result-manifest.json` got out of it. → LOG#^review-block-on-removal
      for (const d of pending) {
        try {
          if (store.removeSkill(d.name, paths) === "removed") pruning.push(d.name);
          else pruneFlagged.push(`! skip    ${d.name}  (~/.claude entry is not ours — left alone)`);
        } catch (e) {
          pruneFailed.push({ name: d.name, error: (e as Error).message });
        }
      }
    }

    // 3. execute the writes
    const next: ResultManifest = {
      schemaVersion: 1,
      appliedAt: new Date().toISOString(),
      // A pruned skill loses its baseline with its bytes. Keeping it would say "apply put this
      // here" about a directory that no longer exists — which reads as `forked` the moment the
      // name is ever reused, and re-creating a deleted skill is exactly what retires its
      // tombstone. → lockfile.mergeUnion
      lastApplied: Object.fromEntries(
        Object.entries(baselines).filter(([name]) => !pruning.includes(name)),
      ),
      failed: [...pruneFailed],
    };
    // Before the write loop, not only at the end of it: the removals are already on disk, so
    // any later throw must not be able to strand a baseline that outlived its bytes.
    if (pruning.length > 0) manifest.write(paths, next);
    const flagged: string[] = [...pruneFlagged];
    let written = 0;

    const hashOf = new Map(lock.skills.map((s) => [s.name, s.skillFolderHash]));
    const acted = new Set(ops.map((o) => o.name));

    for (const op of applyPlan.writes(ops)) {
      try {
        const link = store.stageAndSwapSkill(op.name, repo.skillDir(cfg.repoPath, op.name), paths);
        written++;
        const hash = hashOf.get(op.name);
        if (hash) next.lastApplied[op.name] = hash;
        if (link.startsWith("skipped-")) flagged.push(`! link    ${op.name}  (${link.slice(8)})`);
      } catch (e) {
        next.failed.push({ name: op.name, error: (e as Error).message });
      }
    }

    // 4. adopt a baseline for what the plan verified pristine, not only for what we wrote.
    //    On the machine that pushed, apply is a 0-op by construction — without this it would
    //    never hold a baseline, and every later edit would read `collision` instead of
    //    `forked`. Skipped skills are deliberately left alone: recording a fork as the
    //    baseline would bless it. → LOG 2026-07-27
    for (const ref of lock.skills) {
      if (acted.has(ref.name)) continue;
      if (ref.skillFolderHash) next.lastApplied[ref.name] = ref.skillFolderHash;
    }
    manifest.write(paths, next);

    // 5. packages. Kept out of the result manifest — that file is the fork baseline for skill
    //    bytes, and the CLI's own json already records what is installed. One bad plugin must
    //    not abort the rest, so failures are collected and reported, never thrown.
    const pkgFailed: string[] = [];
    let installed = 0;
    for (const op of pluginOps) {
      try {
        if (op.kind === "marketplace") await pkg.ensureMarketplace(op.arg);
        else await pkg.installPlugin(op.arg);
        installed++;
      } catch (e) {
        pkgFailed.push(`${op.name}: ${(e as Error).message}`);
      }
    }
    if (pluginOps.length > 0) log(`pkg     ${installed} installed · ${pkgFailed.length} failed`);
    for (const f of pkgFailed) process.stderr.write(`failed  ${f}\n`);

    log(`apply   ${written} written · ${next.failed.length} failed`);
    for (const line of [...flagged, ...ops.filter((o) => o.kind === "skip").map(renderSkip)]) {
      log(line);
    }
    if (next.failed.length > 0) {
      for (const f of next.failed) process.stderr.write(`failed  ${f.name}: ${f.error}\n`);
    }
    if (written > 0 || installed > 0) log("note    restart the session to load what was applied");

    return next.failed.length + flagged.length + counts.skip + pkgFailed.length > 0
      ? ExitCode.Drift
      : ExitCode.Clean;
  });
}

const renderSkip = (o: Op): string => `! skip    ${o.name}  (${o.reason})`;

function tally(ops: readonly Op[]): { line: string; skip: number } {
  const n = { install: 0, relink: 0, skip: 0 };
  for (const o of ops) n[o.kind]++;
  const line =
    ops.length === 0 ? "nothing to do" : `${n.install} install · ${n.relink} relink · ${n.skip} skip`;
  return { line, skip: n.skip };
}
