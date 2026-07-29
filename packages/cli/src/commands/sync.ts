// `sync` — resolve what `apply` refused to decide. Two-directional by nature: taking theirs
// writes this machine, keeping mine writes the store. → wiki/apply-engine.md
//
// Composition, not reclassification: apply plans first, and only its `conflict` skips reach
// the picker. Anything apply can settle alone (install, relink, identical bytes) is settled by
// `apply`, deliberately — sync is not a second reconciler.
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import {
  ExitCode,
  resolveStorePaths,
  store,
  lockfile,
  applyPlan,
  syncPlan,
  secretScan,
  git,
  repo,
  config,
  manifest,
  mutex,
  tty,
  type Conflict,
  type Publishable,
  type Side,
} from "@agentbase/core";

export interface SyncOptions {
  /** resolve every conflict by its newest-wins default and publish nothing. */
  newest?: boolean;
}

type Ask = (prompt: string) => Promise<string>;

export async function sync(opts: SyncOptions = {}, log = console.log, ask?: Ask): Promise<number> {
  const paths = resolveStorePaths();
  const cfg = config.read(paths);
  if (!cfg) {
    process.stderr.write("not initialised on this machine — run: agentbase init --repo <url>\n");
    return ExitCode.Error;
  }

  // Refused here, before the mutex and before a single byte moves. Whether this run would have
  // reached a prompt is not knowable until the plan exists, and a guard that only fires on the
  // runs that happen to conflict is the exact shape of the bug it replaces: silent for weeks,
  // then a false clean on the one session that mattered. `--newest` is the unattended
  // invocation, and it is the only one. → LOG 2026-07-28
  if (!opts.newest && !ask && !tty.isInteractive()) {
    process.stderr.write(
      "sync needs a terminal — rerun it in one, or use --newest for an unattended run\n",
    );
    return ExitCode.Conflict;
  }

  return mutex.withLock(paths.mutexPath, async () => {
    const pulled = await git.pullFfOnly(cfg.repoPath);
    if (pulled.code !== 0) {
      process.stderr.write(
        `remote could not be fast-forwarded — nothing was resolved:\n${pulled.stderr.trim()}\n`,
      );
      return ExitCode.Conflict;
    }

    const raw = repo.readLock(cfg.repoPath);
    if (!raw) {
      process.stderr.write("the env repo holds no lock yet — run `agentbase push` on a machine first\n");
      return ExitCode.Error;
    }
    const lock = lockfile.parse(raw);
    const local = store.readSkills(paths);
    const baselines = manifest.baselines(paths);

    const plan = syncPlan.computeSyncPlan({
      ops: applyPlan.computePlan({
        refs: lock.skills,
        dest: store.readDestination(paths, lock.skills, baselines),
        repoSkills: new Set(repo.listSkills(cfg.repoPath)),
      }),
      refs: lock.skills,
      local,
      bucketOf: store.classifySkillDir,
      // A tombstoned skill is absent from `refs`, so it would otherwise read as "exists only
      // here" and land in the publish list — undoing a deletion through the one command that
      // never says the word. → LOG#^removal-tombstones
      deleted: new Set(lock.deletions.map((d) => d.name)),
    });

    const idle = plan.conflicts.length === 0 && plan.publish.length === 0;
    log(
      idle
        ? "sync    nothing to resolve"
        : `sync    ${plan.conflicts.length} conflict · ${plan.publish.length} here only`,
    );

    // sync builds its lock side with an empty plugin list, so plugins can only carry forward
    // from what the repo already held: this machine's stay invisible until a push. Saying so
    // is the whole fix — publishing them here would give the lock's plugin section a second
    // writer, and `push` owns it.
    //
    // ponytail: a note, not a publish. If forgetting `push` keeps biting, publish them — the
    // union merge tolerates two writers of the section; the reason not to is ownership.
    const inLock = new Set(lock.plugins.map((p) => `${p.name}@${p.marketplace}`));
    const unpublished = store
      .readPlugins(paths)
      .filter((p) => !inLock.has(`${p.name}@${p.marketplace}`)).length;
    if (unpublished > 0) {
      log(`note    ${unpublished} plugin(s) not in the lock — run: agentbase push`);
    }

    if (idle) return ExitCode.Clean;

    const rl = opts.newest || ask ? undefined : createInterface({ input: process.stdin, output: process.stdout });
    const prompt: Ask = ask ?? (async (q) => (rl ? (await rl.question(q)).trim() : ""));
    try {
      const takeTheirs: string[] = [];
      const keepMine: string[] = [];

      for (const c of plan.conflicts) {
        const choice = opts.newest ? defaultOf(c) : await pick(c, cfg.repoPath, paths, prompt, log);
        if (choice === "theirs") takeTheirs.push(c.name);
        else if (choice === "mine") keepMine.push(c.name);
      }

      const publish = await askPublish(plan.publish, opts, prompt, log);

      // 1. this machine's side
      const prev = manifest.read(paths) ?? manifest.EMPTY;
      const next = { ...prev, lastApplied: { ...prev.lastApplied } };
      const hashOf = new Map(lock.skills.map((s) => [s.name, s.skillFolderHash]));
      // Collected, never thrown — as in apply. A throw here would abandon the run after some
      // skills were already swapped but before the baseline is written, so the next `sync`
      // reads them as collisions and re-asks for choices you already made.
      const failed: string[] = [];
      for (const name of takeTheirs) {
        try {
          const link = store.stageAndSwapSkill(name, repo.skillDir(cfg.repoPath, name), paths);
          const h = hashOf.get(name);
          if (h) next.lastApplied[name] = h;
          if (link.startsWith("skipped-")) log(`! link    ${name}  (${link.slice(8)})`);
        } catch (e) {
          failed.push(`${name}: ${(e as Error).message}`);
        }
      }
      for (const f of failed) process.stderr.write(`failed  ${f}\n`);

      // 2. the store's side — my bytes become the shared truth, so my hash becomes the baseline
      const outgoing = local.filter((s) => keepMine.includes(s.name) || publish.includes(s.name));
      if (outgoing.length > 0) {
        repo.writeSkillBytes(cfg.repoPath, outgoing);
        // THE GATE — over what is about to be committed, before any commit exists. A secret in
        // git history survives deleting the file.
        const hits = secretScan.scan(repo.readTree(cfg.repoPath));
        if (hits.length > 0) {
          // The write above already landed in the clone, and the gate re-scans the WHOLE tree
          // on every run — so returning here without undoing it wedges every later sync and
          // push on a skill the user did not just touch. Nothing else writes this repo before
          // the gate, so HEAD is exactly the pre-write state.
          const reverted = await git.revertToHead(cfg.repoPath);
          // The swaps above are not rolled back and must not be: those bytes are on disk, and
          // the baseline describing them is written here. Skipping it would leave a baseline
          // naming bytes that are gone — which reads as `forked`, so apply guards the skill
          // and refuses it from then on, over a run that reported committing nothing.
          manifest.write(paths, { ...next, appliedAt: new Date().toISOString() });
          process.stderr.write(
            `BLOCKED — ${hits.length} possible secret(s) in the staged tree:\n` +
              `${secretScan.format(hits)}\n\nnothing was committed. ` +
              `${reverted ? "the env repo was rolled back to its last commit" : "WARNING: the env repo could not be rolled back — later runs will block until it is clean"}.\n`,
          );
          return ExitCode.SecretBlocked;
        }
        // `sync` is the lock's second writer, so it owes the same baseline set `push` does:
        // without it every tombstone whose skill this machine still holds is retired here.
        const merged = lockfile.mergeUnion(
          lockfile.build({ skills: outgoing, plugins: [], marketplaces: [] }, { hashOf: (s) => store.hashSkillDir(s.dir) }),
          lock,
          new Set(repo.listSkills(cfg.repoPath)),
          new Set(Object.keys(baselines)),
        );
        repo.writeLock(cfg.repoPath, lockfile.serialize(merged));
        for (const s of outgoing) next.lastApplied[s.name] = store.hashSkillDir(s.dir);

        if (await git.commitAll(cfg.repoPath, `sync: ${cfg.machineId}`)) {
          const pushed = await git.push(cfg.repoPath);
          if (pushed.code !== 0) {
            process.stderr.write(`resolved locally, but the push failed:\n${pushed.stderr.trim()}\n`);
            manifest.write(paths, { ...next, appliedAt: new Date().toISOString() });
            return ExitCode.Conflict;
          }
        }
      }

      manifest.write(paths, { ...next, appliedAt: new Date().toISOString() });
      log(
        `sync    ${takeTheirs.length - failed.length} took theirs · ${keepMine.length} kept mine · ` +
          `${publish.length} published${failed.length > 0 ? ` · ${failed.length} failed` : ""}`,
      );
      if (takeTheirs.length > 0) log("note    restart the session to load what changed");
      return failed.length > 0 ? ExitCode.Drift : ExitCode.Clean;
    } finally {
      rl?.close();
    }
  });
}

const defaultOf = (c: Conflict): Side | "skip" => c.newer ?? "skip";

async function pick(
  c: Conflict,
  repoPath: string,
  paths: ReturnType<typeof resolveStorePaths>,
  ask: Ask,
  log: (s: string) => void,
): Promise<Side | "skip"> {
  const def = defaultOf(c);
  const hint =
    c.newer === undefined ? "no usable timestamps" : `${c.newer} newer (${ago(c, c.newer)})`;
  log(`\n! ${c.name}  — ${c.reason}`);
  log(`  ${hint}`);

  for (;;) {
    const answer = (
      await ask(`  [a] keep mine  [b] take theirs  [d] diff  [s] skip  [enter] ${def} > `)
    ).toLowerCase();
    if (answer === "") return def;
    if (answer === "a") return "mine";
    if (answer === "b") return "theirs";
    if (answer === "s") return "skip";
    if (answer === "d") {
      showDiff(repo.skillDir(repoPath, c.name), join(paths.agentsSkills, c.name));
      continue;
    }
    log("  a / b / d / s, or enter");
  }
}

/**
 * `git diff --no-index` **exits 1 whenever the files differ** — which is every conflict, by
 * definition. Treating that as failure would break the diff key on the first press.
 */
function showDiff(theirs: string, mine: string): void {
  spawnSync("git", ["diff", "--no-index", "--color=always", theirs, mine], { stdio: "inherit" });
}

async function askPublish(
  items: readonly Publishable[],
  opts: SyncOptions,
  ask: Ask,
  log: (s: string) => void,
): Promise<string[]> {
  if (items.length === 0) return [];
  // --newest resolves conflicts, it does not decide what to share. Publishing is opt-in.
  if (opts.newest) {
    log(`\n  ${items.length} skills exist only here — rerun without --newest to publish them`);
    return [];
  }

  log(`\n  ${items.length} skills exist only here:`);
  for (const i of items) log(`    ${i.name}${i.tracked ? "" : "  (no known upstream)"}`);

  const answer = (await ask("  publish all? [y/n/pick] > ")).toLowerCase();
  if (answer === "y") return items.map((i) => i.name);
  if (answer !== "pick") return [];

  const chosen: string[] = [];
  for (const i of items) {
    if ((await ask(`    ${i.name}? [y/N] > `)).toLowerCase() === "y") chosen.push(i.name);
  }
  return chosen;
}

/** Relative age of the winning side, for the one-line summary. */
function ago(c: Conflict, side: Side): string {
  const at = side === "mine" ? c.mineAt : c.theirsAt;
  const other = side === "mine" ? c.theirsAt : c.mineAt;
  if (!at || !other) return "?";
  const mins = Math.round((Date.parse(at) - Date.parse(other)) / 60000);
  if (mins < 60) return `${mins}m`;
  if (mins < 1440) return `${Math.round(mins / 60)}h`;
  return `${Math.round(mins / 1440)}d`;
}
