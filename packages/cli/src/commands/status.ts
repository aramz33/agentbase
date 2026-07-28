// `status` — the read-only report: what `apply` would do, what `push` would carry, which
// skills the fork-guard is holding, and what the last run left behind. → wiki/features/status.md
//
// Never pulls and never takes the mutex. A diagnostic that blocks — or that fails outright
// because another session is mid-push — is worse than a marginally stale read.
//
// That trade is NOT bought back by `behind`: with no fetch there is no ref to count against,
// so a never-fetched clone reads 0 and a stale one is invisible either way. What the report
// owes the reader is the caveat, not a number it cannot stand behind. → renderDivergence
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  ExitCode,
  resolveStorePaths,
  store,
  overlay,
  lockfile,
  applyPlan,
  forkHashing,
  git,
  repo,
  config,
  manifest,
  type Op,
  type SkillState,
  type DestinationSkill,
} from "@agentbase/core";

export interface StatusOptions {
  json?: boolean;
}

export async function status(opts: StatusOptions = {}, log = console.log): Promise<number> {
  const paths = resolveStorePaths();
  const cfg = config.read(paths);
  if (!cfg) {
    process.stderr.write("not initialised on this machine — run: agentbase init --repo <url>\n");
    return ExitCode.Error;
  }

  const raw = repo.readLock(cfg.repoPath);
  if (!raw) {
    process.stderr.write("the env repo holds no lock yet — run `agentbase push` on a machine first\n");
    return ExitCode.Error;
  }
  const lock = lockfile.parse(raw);

  const state = store.readState(paths);
  const baselines = manifest.baselines(paths);
  // Hashed once. The drift plan, the fork axis and the push-side diff all ask the same
  // question of the same bytes, and hashing a real store three times is 66MB of reads.
  //
  // ponytail: once is still every skill — 221 dirs, ~22MB, on a command whose whole point is
  // being cheap enough to run any time. Fine by hand; the wrong bar the day a hook calls it.
  const diskHash = new Map(state.skills.map((s) => [s.name, store.hashSkillDir(s.dir)]));

  // 1. drift, device <- repo: literally the plan `apply` would execute. Keyed on bytes and
  //    never on ~/.claude link state — 32 store skills carry no link on the real machine, and
  //    counting those as drift would report a permanent, unfixable 32. → apply-plan.ts
  //
  // ponytail: this loop and apply's are two hand-written readings of the same destination, and
  // they ALREADY disagree — apply asks `existsSync`, this asks `store.readSkills`, which
  // filters on `isDirectory()` and so answers false for a symlinked store entry. Latent only
  // because the store holds none today. The fix is one `readDestination` in core, and it wants
  // its own pass rather than a drive-by here. → apply.ts step 2
  const dest = new Map<string, DestinationSkill>();
  for (const ref of lock.skills) {
    const hash = diskHash.get(ref.name);
    if (hash === undefined) continue; // absent → the planner installs
    dest.set(ref.name, {
      diskHash: hash,
      lastAppliedHash: baselines[ref.name],
      hasNestedGit: existsSync(join(paths.agentsSkills, ref.name, ".git")),
    });
  }
  const ops = applyPlan.computePlan({
    refs: lock.skills,
    dest,
    repoSkills: new Set(repo.listSkills(cfg.repoPath)),
  });
  const pluginOps = applyPlan.computePluginPlan({
    marketplaces: lock.marketplaces,
    plugins: lock.plugins,
    haveMarketplaces: new Set(state.marketplaces.map((m) => m.name)),
    havePlugins: new Set(state.plugins.map((p) => `${p.name}@${p.marketplace}`)),
  });

  // 2. drift, device -> repo: what a push from here would add. `diff(repo, local)` reads
  //    `added` as "on this machine, not in the repo"; `removed`/`changed` are the same facts
  //    the plan above already states, so only `added` is reported.
  const shared = overlay.selectShared(state.skills, (s) => store.classifySkillDir(s.name));
  const local = lockfile.build(
    { ...state, skills: shared },
    { hashOf: (s) => diskHash.get(s.name) ?? "" },
  );
  const outgoing = lockfile.diff(lock, local);

  // 3. the fork axis — local bytes vs their declared origin, for everything the lock names
  //    and this machine actually holds.
  const fork: Record<SkillState, string[]> = {
    pristine: [], forked: [], collision: [], authored: [], "no-source": [],
  };
  for (const ref of lock.skills) {
    const hash = diskHash.get(ref.name);
    if (hash === undefined) continue;
    fork[forkHashing.classify({ ref, diskHash: hash, lastAppliedHash: baselines[ref.name] })]
      .push(ref.name);
  }

  // 4. pending — ops the last apply could not land, plus unpushed/unpulled commits.
  const failed = manifest.read(paths)?.failed ?? [];
  const divergence = await git.aheadBehind(cfg.repoPath);

  const pushCount =
    outgoing.skills.added.length +
    outgoing.plugins.added.length +
    outgoing.marketplaces.added.length;
  // ponytail: `?? 0` reads an unknown divergence as clean, the same shape of claim `doctor`'s
  // `healthy` just stopped making. Needs a tri-state verdict here too, which is a spec call.
  const clean =
    ops.length === 0 &&
    pluginOps.length === 0 &&
    pushCount === 0 &&
    failed.length === 0 &&
    (divergence?.ahead ?? 0) === 0 &&
    (divergence?.behind ?? 0) === 0;

  if (opts.json) {
    log(
      JSON.stringify(
        {
          clean,
          repo: {
            head: await git.head(cfg.repoPath),
            branch: await git.currentBranch(cfg.repoPath),
            ahead: divergence?.ahead ?? null,
            behind: divergence?.behind ?? null,
          },
          apply: {
            // `conflict` beside `reason`, always a boolean: it is the field that exists so a
            // consumer never has to string-match the sentence. → applyPlan.Op
            skills: ops.map((o) => ({
              kind: o.kind,
              name: o.name,
              reason: o.reason,
              conflict: o.conflict === true,
            })),
            packages: pluginOps.map((o) => ({ kind: o.kind, name: o.name })),
          },
          push: {
            skills: outgoing.skills.added.map((s) => s.name),
            plugins: outgoing.plugins.added.map((p) => `${p.name}@${p.marketplace}`),
            marketplaces: outgoing.marketplaces.added.map((m) => m.name),
          },
          fork,
          pending: { failed },
        },
        null,
        2,
      ),
    );
    return clean ? ExitCode.Clean : ExitCode.Drift;
  }

  log(`repo    ${await git.head(cfg.repoPath)} on ${await git.currentBranch(cfg.repoPath)} · ${renderDivergence(divergence)}`);
  log(`apply   ${tally(ops)}${pluginOps.length > 0 ? ` · ${pluginOps.length} package` : ""}`);
  log(`push    ${pushCount === 0 ? "nothing to publish" : `${pushCount} new (${outgoing.skills.added.length} skill · ${outgoing.plugins.added.length} plugin · ${outgoing.marketplaces.added.length} marketplace)`}`);
  log(`fork    ${forkLine(fork)}`);
  log(`pending ${failed.length === 0 ? "none" : `${failed.length} failed`}`);

  if (ops.length > 0) log(applyPlan.render(ops));
  for (const o of pluginOps) log(`+ ${o.kind.padEnd(11)} ${o.name}`);
  for (const s of outgoing.skills.added) log(`^ publish   ${s.name}`);
  for (const f of failed) log(`! failed    ${f.name}  (${f.error})`);

  return clean ? ExitCode.Clean : ExitCode.Drift;
}

/**
 * "as of the last fetch" is on BOTH branches, deliberately. `status` does not touch the
 * network, so a machine whose clone is a commit behind still counts 0/0 until something
 * fetches — and rendering that as "in sync with origin" would be a claim this command has no
 * way to make. → git.aheadBehind
 */
function renderDivergence(d: { ahead: number; behind: number } | undefined): string {
  if (!d) return "no origin ref — never fetched";
  const state = d.ahead === 0 && d.behind === 0 ? "even with" : `${d.ahead} ahead · ${d.behind} behind`;
  return `${state} origin (as of the last fetch)`;
}

function tally(ops: readonly Op[]): string {
  const n = { install: 0, relink: 0, skip: 0 };
  for (const o of ops) n[o.kind]++;
  return ops.length === 0
    ? "nothing to do"
    : `${n.install} install · ${n.relink} relink · ${n.skip} skip`;
}

/** Empty buckets are dropped — a row of five zeroes says less than the two that are non-zero. */
function forkLine(fork: Record<SkillState, string[]>): string {
  const parts = Object.entries(fork)
    .filter(([, names]) => names.length > 0)
    .map(([kind, names]) => `${names.length} ${kind}`);
  return parts.length === 0 ? "no shared skills here yet" : parts.join(" · ");
}
