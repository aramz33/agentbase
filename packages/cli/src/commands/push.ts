// `push` — snapshot this machine into the env repo: lock + skill bytes, secret gate, ff push.
// Order is build -> gate -> commit (ARCHITECTURE §4): a hit must block before anything is
// committed, because a secret in git history survives deleting the file.
import {
  ExitCode,
  resolveStorePaths,
  store,
  overlay,
  lockfile,
  secretScan,
  git,
  repo,
  config,
  manifest,
  mutex,
  type Deletion,
  type StorePaths,
} from "@agentbase/core";
import { confirmMachine, type Ask } from "../confirm.js";

const PUSH_RETRIES = 3;

/**
 * The pruning machine has to forget what it just buried, or it keeps claiming apply put those
 * bytes here — and re-creating the name would then read as the deleted skill returning, so its
 * own tombstone would suppress it forever. `apply --prune` does the same on the receiving side.
 *
 * Only after the push lands. Dropped earlier, a failed push would leave the deletion unowned:
 * the retry recomputes `gone` from the baselines, finds none, and the tombstone could never be
 * published at all.
 */
function forgetBaselines(paths: StorePaths, names: readonly string[]): void {
  if (names.length === 0) return;
  const prev = manifest.read(paths);
  if (!prev) return;
  manifest.write(paths, {
    ...prev,
    lastApplied: Object.fromEntries(
      Object.entries(prev.lastApplied).filter(([name]) => !names.includes(name)),
    ),
  });
}

export interface PushOptions {
  /** publish the deletions made on this machine as tombstones. Destructive for other devices. */
  prune?: boolean;
  /** the machine's own name, scripted form of the typed confirmation. */
  confirm?: string;
}

export async function push(
  log = console.log,
  opts: PushOptions = {},
  ask?: Ask,
): Promise<number> {
  const paths = resolveStorePaths();
  const cfg = config.read(paths);
  if (!cfg) {
    process.stderr.write("not initialised on this machine — run: agentbase init --repo <url>\n");
    return ExitCode.Error;
  }

  return mutex.withLock(paths.mutexPath, async () => {
    // 1. read the machine
    const state = store.readState(paths);

    // 2. drop per-machine dirs (`learned/` accumulates → pure push-noise)
    const shared = overlay.selectShared(state.skills, (s) => store.classifySkillDir(s.name));
    const excluded = state.skills.length - shared.length;

    // 3. what this machine deleted. A skill the lock names, absent from disk here, WITH a
    //    baseline: apply put it here and it is gone, so the deletion was deliberate. Without a
    //    baseline the machine simply never had it, and the two are otherwise identical at this
    //    point. → LOG#^removal-tombstones
    const previousRaw = repo.readLock(cfg.repoPath);
    const previous = previousRaw !== undefined ? lockfile.parse(previousRaw) : undefined;
    const baselines = manifest.baselines(paths);
    const heldBaselines = new Set(Object.keys(baselines));
    //    Presence is `store.skillPresent`, NOT the enumeration `state.skills` came from:
    //    `readSkills` filters on `isDirectory()`, so a symlinked store entry read as deleted and
    //    this line tombstoned a skill that is still here. → LOG#^review-block-on-removal
    //
    //    Two guards on the absence itself, and this is the line that most needs them: `gone`
    //    CREATES tombstones — the confirm screen, `removeSkillBytes`, and the refs `mergeUnion`
    //    drops all read from it, so a false absence here is published to every machine as a
    //    deletion. `forgettable` below carried the store-readable guard from the day it was
    //    written; this line, which does strictly more damage, did not. → LOG#^prune-blind-absence
    const gone = store.storeReadable(paths)
      ? (previous?.skills ?? [])
          .map((s) => s.name)
          .filter(
            (name) =>
              store.absenceIsKnowable(name, paths) &&
              !store.skillPresent(name, paths) &&
              heldBaselines.has(name),
          )
      : [];

    let deletions: Deletion[] = [];
    if (gone.length > 0 && !opts.prune) {
      // Named, never acted on. Without this the only feedback for a deliberate `rm` is the
      // skill quietly coming back on the next apply — which is the bug this whole path exists
      // to end, and staying silent about it would just move it one command over.
      log(`note    ${gone.length} skill(s) deleted here — publish with: agentbase push --prune`);
    }
    if (gone.length > 0 && opts.prune) {
      log(`prune   ${gone.length} skill(s) to remove EVERYWHERE:`);
      for (const name of gone) log(`        - ${name}`);
      if (!(await confirmMachine(cfg.machineId, opts.confirm, ask))) {
        process.stderr.write("not confirmed — nothing was pruned\n");
        return ExitCode.Conflict;
      }
      const at = new Date().toISOString();
      deletions = gone.map((name) => ({ name, at, by: cfg.machineId }));
    }

    // 4. build the manifest, hashes recomputed here (never the installer's)
    const lock = lockfile.build(
      { ...state, skills: shared },
      { hashOf: (s) => store.hashSkillDir(s.dir), deletions },
    );

    // 5. materialise the repo. The lock is only rewritten when its CONTENT moved —
    //    `generatedAt` alone would otherwise make every run a commit (SessionEnd fires a
    //    push per session, so that is a junk commit per session).
    repo.ensureSkeleton(cfg.repoPath);
    // Every surviving tombstone, not just the ones this run adds. A machine that still holds a
    // pruned skill re-uploaded its bytes on the next ORDINARY push — the ref stayed hidden, so
    // the repo silently accumulated files the tombstone merely concealed, including whatever was
    // pruned *because* it should not be shared. → LOG#^review-block-on-removal
    const buried = lockfile.tombstones(
      shared.map((s) => s.name),
      deletions,
      previous?.deletions,
      heldBaselines,
    );
    repo.writeSkillBytes(cfg.repoPath, shared);
    // Before `listSkills`, so the two removal mechanisms agree in one pass: the bytes are gone,
    // therefore `mergeUnion` drops the previous ref for exactly the same reason the tombstone
    // does. Leaving them would keep the skill re-referencable by whoever pushes next.
    //
    // Over EVERY surviving tombstone, not just the ones this run adds — that is what stops a
    // machine which still holds a pruned skill from re-uploading it on an ordinary push, and it
    // also sweeps bytes an earlier run leaked. Filtering `shared` above would be a second way to
    // say the same thing: net-identical tree, one more line, and nothing able to witness it.
    repo.removeSkillBytes(cfg.repoPath, [...buried.keys()]);

    // The write above is additive, so the repo may hold skills this machine never had. Union
    // the lock over them or they stay as bytes no device can see. → lockfile.mergeUnion
    const merged = lockfile.mergeUnion(
      lock,
      previous,
      new Set(repo.listSkills(cfg.repoPath)),
      heldBaselines,
    );

    const unchanged = previous !== undefined && lockfile.sameContent(previous, merged);
    if (!unchanged) repo.writeLock(cfg.repoPath, lockfile.serialize(merged));
    log(`lock    ${state.skills.length} skills -> ${shared.length} committed (${excluded} per-machine)`);
    const carried = merged.skills.length - shared.length;
    if (carried > 0) log(`        ${carried} kept from other machines`);
    log(`        ${merged.plugins.length} plugins · ${merged.marketplaces.length} marketplaces`);

    // 6. THE GATE — over what is about to be committed, before any commit exists
    const hits = secretScan.scan(repo.readTree(cfg.repoPath));
    if (hits.length > 0) {
      // Steps 4-5 already landed in the clone, and the gate re-scans the WHOLE tree every run.
      // Store-sourced bytes are re-copied next run so undoing them buys nothing — but anything
      // NOT from the store (a stale file, a secret planted straight into the clone) has no
      // other way out, and left there it blocks every later push and sync forever.
      const reverted = await git.revertToHead(cfg.repoPath);
      process.stderr.write(
        `BLOCKED — ${hits.length} possible secret(s) in the staged tree:\n` +
          `${secretScan.format(hits)}\n\n` +
          `nothing was committed. remove or relocate these, then push again. ` +
          `${reverted ? "the env repo was rolled back to its last commit" : "WARNING: the env repo could not be rolled back — later runs will block until it is clean"}.\n`,
      );
      return ExitCode.SecretBlocked;
    }
    log("gate    0 secret hits");

    // 7. commit + push, bounded retry on a racing remote.
    //
    //    An unchanged tree is NOT proof there is nothing to send. The commit is built before
    //    the retry loop, so a spent budget leaves it on the branch, unpublished — and from
    //    then on the tree matches HEAD every run, so returning here would report "already in
    //    sync" forever over an edit no other machine can ever see. What decides is whether the
    //    branch is ahead of origin, not whether this run is the one that committed.
    //
    //    Still a local read: `aheadBehind` reads the tracking ref, so an idle machine that
    //    genuinely has nothing to send never touches the network — this runs from SessionEnd.
    //    → LOG 2026-07-28
    // Every surviving tombstone whose skill is absent here — NOT this run's `deletions`. A push
    // that spent its retry budget commits the tombstone locally, so the next run recomputes
    // `gone` as empty (the ref is no longer in the local `previous`) and the baseline would
    // never be dropped: the name stays suppressed forever, the exact mechanism tombstones exist
    // to avoid. Still present here = still ours, so its baseline stays and keeps suppressing it.
    // Guarded on the store being readable: with the root gone every name reads as absent, so an
    // idle push would drop EVERY buried baseline at once — and a baseline this machine still
    // needs is what keeps a tombstone suppressing a skill it still holds. Restore the volume and
    // the next push retires those tombstones, republishing what was deliberately deleted.
    const forgettable = store.storeReadable(paths)
      ? [...buried.keys()].filter((name) => !store.skillPresent(name, paths))
      : [];

    const committed = await git.commitAll(cfg.repoPath, `sync: ${cfg.machineId}`);
    const divergence = await git.aheadBehind(cfg.repoPath);
    if (!committed && divergence !== undefined && divergence.ahead === 0) {
      // Forgotten HERE too, and this is the only exit an idle machine ever takes. `ahead === 0`
      // means origin already carries every tombstone this run knows about, so the baselines they
      // bury are as published as they will ever be. Left to the retry loop, a machine with
      // nothing else to send never forgot anything — and a stale baseline is what makes
      // `apply --prune` mistake freshly authored content for the skill that was deleted.
      forgetBaselines(paths, forgettable);
      log("push    nothing to commit — already in sync");
      return ExitCode.Clean;
    }

    for (let attempt = 1; attempt <= PUSH_RETRIES; attempt++) {
      const result = await git.push(cfg.repoPath);
      if (result.code === 0) {
        log(`push    origin ${await git.head(cfg.repoPath)}`);
        forgetBaselines(paths, forgettable);
        return ExitCode.Clean;
      }
      const rebased = await git.pullRebase(cfg.repoPath);
      if (rebased.code !== 0) {
        // Returning on the spot would leave the rebase standing, and `sync` — the very command
        // named below — opens with `pull --ff-only`, which refuses an unmerged index. So does
        // `apply`, on the SessionStart hook path, so the wedge outlives this run.
        const cleared = await git.abandonRebase(cfg.repoPath);
        process.stderr.write(
          `push conflict could not be rebased automatically:\n${rebased.stderr.trim()}\n\n` +
            (cleared
              ? "the env repo was rolled back to origin — your own files were not touched.\n"
              : "WARNING: the env repo could not be rolled back — later runs will halt until it is clean.\n") +
            `resolve interactively: agentbase sync\n`,
        );
        return ExitCode.Conflict;
      }
    }

    process.stderr.write(`push failed after ${PUSH_RETRIES} attempts — resolve with: agentbase sync\n`);
    return ExitCode.Conflict;
  });
}
