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
  mutex,
} from "@agentbase/core";

const PUSH_RETRIES = 3;

export async function push(log = console.log): Promise<number> {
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

    // 3. build the manifest, hashes recomputed here (never the installer's)
    const lock = lockfile.build(
      { ...state, skills: shared },
      { hashOf: (s) => store.hashSkillDir(s.dir) },
    );

    // 4. materialise the repo. The lock is only rewritten when its CONTENT moved —
    //    `generatedAt` alone would otherwise make every run a commit (SessionEnd fires a
    //    push per session, so that is a junk commit per session).
    repo.ensureSkeleton(cfg.repoPath);
    repo.writeSkillBytes(cfg.repoPath, shared);

    // The write above is additive, so the repo may hold skills this machine never had. Union
    // the lock over them or they stay as bytes no device can see. → lockfile.mergeUnion
    const previousRaw = repo.readLock(cfg.repoPath);
    const previous = previousRaw !== undefined ? lockfile.parse(previousRaw) : undefined;
    const merged = lockfile.mergeUnion(lock, previous, new Set(repo.listSkills(cfg.repoPath)));

    const unchanged = previous !== undefined && lockfile.sameContent(previous, merged);
    if (!unchanged) repo.writeLock(cfg.repoPath, lockfile.serialize(merged));
    log(`lock    ${state.skills.length} skills -> ${shared.length} committed (${excluded} per-machine)`);
    const carried = merged.skills.length - shared.length;
    if (carried > 0) log(`        ${carried} kept from other machines`);
    log(`        ${merged.plugins.length} plugins · ${merged.marketplaces.length} marketplaces`);

    // 5. THE GATE — over what is about to be committed, before any commit exists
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

    // 6. commit + push, bounded retry on a racing remote.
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
    const committed = await git.commitAll(cfg.repoPath, `sync: ${cfg.machineId}`);
    const divergence = await git.aheadBehind(cfg.repoPath);
    if (!committed && divergence !== undefined && divergence.ahead === 0) {
      log("push    nothing to commit — already in sync");
      return ExitCode.Clean;
    }

    for (let attempt = 1; attempt <= PUSH_RETRIES; attempt++) {
      const result = await git.push(cfg.repoPath);
      if (result.code === 0) {
        log(`push    origin ${await git.head(cfg.repoPath)}`);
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
