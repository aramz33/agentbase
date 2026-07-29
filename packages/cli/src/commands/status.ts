// `status` — the read-only report: what `apply` would do, what `push` would carry, which
// skills the fork-guard is holding, and what the last run left behind. → wiki/features/status.md
//
// Never pulls and never takes the mutex. A diagnostic that blocks — or that fails outright
// because another session is mid-push — is worse than a marginally stale read.
//
// That trade is NOT bought back by `behind`: with no fetch there is no ref to count against,
// so a never-fetched clone reads 0 and a stale one is invisible either way. What the report
// owes the reader is the caveat, not a number it cannot stand behind. → renderDivergence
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

  // 1. drift, device <- repo: literally the plan `apply` would execute — the same
  //    `readDestination`, so the two commands cannot answer differently about the same store.
  //    Keyed on bytes and never on ~/.claude link state — 32 store skills carry no link on the
  //    real machine, and counting those as drift would report a permanent, unfixable 32.
  //    → apply-plan.ts
  const dest = store.readDestination(paths, lock.skills, baselines, diskHash);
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
  //
  //    This axis reads `readSkills`, NOT `readDestination`, and that is not the divergence
  //    readDestination exists to end: the question here is what `push` would carry, and `push`
  //    enumerates the store the same way. Two different questions, two right readers — whether
  //    the store enumeration should see a symlinked dir at all is `readSkills`' own call.
  const shared = overlay.selectShared(state.skills, (s) => store.classifySkillDir(s.name));
  const local = lockfile.build(
    { ...state, skills: shared },
    { hashOf: (s) => diskHash.get(s.name) ?? "" },
  );
  const outgoing = lockfile.diff(lock, local);

  //    A tombstoned skill is absent from `lock.skills`, so `diff` calls it `added` and this
  //    command offered to publish an already-dead name. `lockfile.tombstones` is the same
  //    computation `push` runs, so the two cannot disagree about which names are buried — and a
  //    tombstone whose skill is held WITHOUT a baseline is retired there, meaning `push` really
  //    would republish it and `^ publish` is right. → LOG#^review-block-on-removal
  const buried = lockfile.tombstones(
    shared.map((s) => s.name),
    [],
    lock.deletions,
    new Set(Object.keys(baselines)),
  );
  const publishable = outgoing.skills.added.filter((s) => !buried.has(s.name));
  // The removals `apply --prune` would carry out here — same two filters apply uses, because
  // this command promises it cannot answer differently about the same store.
  const pendingDeletions = lock.deletions.filter(
    (d) => store.skillPresent(d.name, paths) && baselines[d.name] !== undefined,
  );

  // 3. the fork axis — local bytes vs their declared origin, for everything the lock names
  //    and this machine actually holds. Same destination as the plan, deliberately: a skill the
  //    planner is about to install cannot be one the fork axis silently omits.
  const fork: Record<SkillState, string[]> = {
    pristine: [], forked: [], collision: [], authored: [], "no-source": [],
  };
  for (const ref of lock.skills) {
    const d = dest.get(ref.name);
    if (d?.diskHash === undefined) continue;
    fork[forkHashing.classify({ ref, diskHash: d.diskHash, lastAppliedHash: d.lastAppliedHash })]
      .push(ref.name);
  }

  // 4. pending — ops the last apply could not land, plus unpushed/unpulled commits.
  const failed = manifest.read(paths)?.failed ?? [];
  const divergence = await git.aheadBehind(cfg.repoPath);

  const pushCount =
    publishable.length +
    outgoing.plugins.added.length +
    outgoing.marketplaces.added.length;
  // An unknown divergence is not a clean one. `?? 0` read a clone with no tracking ref as even
  // with origin — the exact claim `renderDivergence` two lines of output later refuses to make,
  // and the same shape of false green `doctor` stopped printing. No third verdict is needed:
  // `clean` is a promise, and a promise that cannot be checked is not kept. → LOG 2026-07-28
  const clean =
    ops.length === 0 &&
    pluginOps.length === 0 &&
    pushCount === 0 &&
    failed.length === 0 &&
    // `apply --dry-run` counts these into `Drift`; a green `status` beside a drifting `apply`
    // is the false green this axis exists to refuse.
    pendingDeletions.length === 0 &&
    divergence !== undefined &&
    divergence.ahead === 0 &&
    divergence.behind === 0;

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
            skills: publishable.map((s) => s.name),
            plugins: outgoing.plugins.added.map((p) => `${p.name}@${p.marketplace}`),
            marketplaces: outgoing.marketplaces.added.map((m) => m.name),
          },
          fork,
          pending: {
            failed,
            deletions: pendingDeletions.map((d) => ({ name: d.name, by: d.by, at: d.at })),
          },
        },
        null,
        2,
      ),
    );
    return clean ? ExitCode.Clean : ExitCode.Drift;
  }

  log(`repo    ${await git.head(cfg.repoPath)} on ${await git.currentBranch(cfg.repoPath)} · ${renderDivergence(divergence)}`);
  log(`apply   ${tally(ops)}${pluginOps.length > 0 ? ` · ${pluginOps.length} package` : ""}`);
  log(`push    ${pushCount === 0 ? "nothing to publish" : `${pushCount} new (${publishable.length} skill · ${outgoing.plugins.added.length} plugin · ${outgoing.marketplaces.added.length} marketplace)`}`);
  log(`fork    ${forkLine(fork)}`);
  const pendingBits = [
    failed.length > 0 ? `${failed.length} failed` : "",
    pendingDeletions.length > 0 ? `${pendingDeletions.length} removal` : "",
  ].filter(Boolean);
  log(`pending ${pendingBits.length === 0 ? "none" : pendingBits.join(" · ")}`);

  if (ops.length > 0) log(applyPlan.render(ops));
  for (const o of pluginOps) log(`+ ${o.kind.padEnd(11)} ${o.name}`);
  for (const s of publishable) log(`^ publish   ${s.name}`);
  for (const d of pendingDeletions) log(`- remove    ${d.name}  (deleted on ${d.by})`);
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
