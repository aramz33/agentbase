import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { ExitCode, mutex } from "@agentbase/core";
import { init } from "../src/commands/init.js";
import { push } from "../src/commands/push.js";
import { sync } from "../src/commands/sync.js";
import {
  sandbox,
  seedStore,
  answers,
  remoteFiles,
  remoteFile,
  remoteMode,
  remoteCommitCount,
  commitToRemote,
  rejectPushes,
  allowPushes,
  pushAttempts,
  captureStderr,
  envRepo,
  worktreeStatus,
  LIVE_TOKEN,
  quiet,
} from "./helpers.js";

const lockOf = (home: string) =>
  JSON.parse(readFileSync(join(home, ".agentbase", "env", "agentbase.lock.json"), "utf8"));

/** A pid that certainly names nothing: a child run to completion, so node has reaped it. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  const pid = child.pid as number;
  assert.throws(
    () => process.kill(pid, 0),
    "the fixture pid is still alive — this would silently become the live-holder test",
  );
  return pid;
}

test("push writes lock + bytes and pushes them", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    assert.equal(await init({ repo: sb.remote }, quiet), 0);
    assert.equal(await push(quiet), 0);

    const lock = lockOf(sb.home);
    assert.equal(lock.schemaVersion, 1);
    assert.deepEqual(
      lock.skills.map((s: { name: string }) => s.name),
      ["caveman", "humanizer", "research-lookup"],
    );
    assert.equal(lock.plugins[0].gitCommitSha, "27d2b86");

    const tracked = remoteFiles(sb.remote);
    assert.ok(tracked.includes("skills/caveman/SKILL.md"));
  } finally {
    sb.cleanup();
  }
});

test("every skill ref carries agentbase's own v1: hash, never the installer's", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const lock = lockOf(sb.home);
    for (const s of lock.skills) assert.match(s.skillFolderHash, /^v1:[0-9a-f]{64}$/);
    // the .skill-lock.json value for caveman was "not-ours" — it must not survive
    const caveman = lock.skills.find((s: { name: string }) => s.name === "caveman");
    assert.notEqual(caveman.skillFolderHash, "not-ours");
  } finally {
    sb.cleanup();
  }
});

test("per-machine dirs never reach the repo", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    assert.equal(remoteFiles(sb.remote).some((f) => f.startsWith("skills/learned/")), false);
    assert.equal(lockOf(sb.home).skills.some((s: { name: string }) => s.name === "learned"), false);
  } finally {
    sb.cleanup();
  }
});

// The two findings that motivated using cpSync+filter over a readSkillFiles rebuild.
test("a skill carrying a nested .git still commits its bytes, and .git is excluded", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const tracked = remoteFiles(sb.remote);
    // without the filter, git records a gitlink and this file silently never lands
    assert.ok(tracked.includes("skills/humanizer/SKILL.md"));
    assert.equal(tracked.some((f) => f.startsWith("skills/humanizer/.git/")), false);
  } finally {
    sb.cleanup();
  }
});

test("an executable skill script stays executable in the repo", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    assert.equal(remoteMode(sb.remote, "skills/research-lookup/scripts/lookup.py"), "100755");
  } finally {
    sb.cleanup();
  }
});

// The idle run must also stay OFF the network. `push` fires from SessionEnd, so a machine with
// nothing to send and no connection has to exit 0 rather than burn the retry budget on a remote
// it cannot reach — which is what deciding on `ahead` rather than on `committed` buys.
//
// An unreachable origin is the only witness available. `rejectPushes` cannot serve here: git
// answers "Everything up-to-date" locally and never opens a receive-pack, so its hook does not
// run and its counter stays 0 whether or not the push was attempted.
test("a second push with no changes commits nothing and never reaches the remote", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    const before = remoteCommitCount(sb.remote);

    const gone = join(sb.remote, "..", "no-such-remote.git");
    spawnSync("git", ["-C", envRepo(sb.home), "remote", "set-url", "origin", gone]);

    assert.equal(await push(quiet), 0, "an idle push went to an origin it could not reach");
    assert.equal(remoteCommitCount(sb.remote), before);
  } finally {
    sb.cleanup();
  }
});

test("a planted secret blocks the push with exit 3 and commits nothing", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    const before = remoteCommitCount(sb.remote);

    mkdirSync(join(sb.home, ".agents", "skills", "leaky"), { recursive: true });
    writeFileSync(join(sb.home, ".agents", "skills", "leaky", "SKILL.md"), `token: ${LIVE_TOKEN}\n`);

    assert.equal(await push(quiet), 3);
    assert.equal(remoteCommitCount(sb.remote), before);
    assert.equal(remoteFiles(sb.remote).some((f) => f.startsWith("skills/leaky/")), false);
    assert.equal(worktreeStatus(envRepo(sb.home)), "", "a blocked push must undo its own write");
  } finally {
    sb.cleanup();
  }
});

// The gate reads the whole repo, not `skills/` — but every gate test until now planted its
// token inside a skill, so the rest of the tree was scanned by nobody.
test("a secret outside skills/ blocks the push just the same", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    const before = remoteCommitCount(sb.remote);

    writeFileSync(join(envRepo(sb.home), "plugin-cache", "notes.md"), `token: ${LIVE_TOKEN}\n`);

    assert.equal(await push(quiet), ExitCode.SecretBlocked);
    assert.equal(remoteCommitCount(sb.remote), before);
    // This is the hit no rerun can clear on its own: nothing re-copies this file, so left in
    // place it blocks every later push and sync over bytes the store never had.
    assert.equal(worktreeStatus(envRepo(sb.home)), "");
    assert.equal(await push(quiet), ExitCode.Clean, "and the block must not outlive the removal");
  } finally {
    sb.cleanup();
  }
});

// The single-flight guarantee, from the caller's side. One process cannot contend for its own
// lock, so the holder is planted — and our own pid is by definition alive, which is exactly
// what separates a held lock from one a killed session left behind.
test("a lock held by a live process refuses the run instead of racing it", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    const lock = join(sb.home, ".agentbase", "lock");
    writeFileSync(lock, String(process.pid));

    await assert.rejects(push(quiet), (e: unknown) => e instanceof mutex.Busy);

    assert.equal(readFileSync(lock, "utf8"), String(process.pid), "the holder's lock must survive");
  } finally {
    sb.cleanup();
  }
});

// The reclaim branch proper: a pid that WAS a process. `Number("".trim())` is 0, which is
// falsy, so an empty lock file short-circuits `holder && isAlive(holder)` and never reaches the
// liveness check at all — the case below covers a truncated write, not a dead holder.
test("a lock naming a holder that has exited is reclaimed, not obeyed forever", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);

    const dead = deadPid();
    writeFileSync(join(sb.home, ".agentbase", "lock"), String(dead));

    assert.equal(await push(quiet), ExitCode.Clean);
  } finally {
    sb.cleanup();
  }
});

test("a lock file left truncated by an interrupted write is reclaimed too", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    // a SIGKILL between `open(wx)` and the write: the file exists, it names nobody
    writeFileSync(join(sb.home, ".agentbase", "lock"), "");

    assert.equal(await push(quiet), ExitCode.Clean);
  } finally {
    sb.cleanup();
  }
});

// The retry loop had never iterated past its first attempt. A remote that refuses every push
// without ever diverging makes each rebase a no-op success, so nothing but the attempt budget
// can end the loop.
//
// The witness is the remote's own count of pushes it refused. `after 3 attempts` in stderr
// only pins the constant the message interpolates — a loop that gave up after one pass prints
// the same line, and coverage cannot separate them either, since every iteration runs the same
// lines.
test("a remote that refuses every push is retried exactly PUSH_RETRIES times", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    const before = remoteCommitCount(sb.remote);

    rejectPushes(sb.remote);
    writeFileSync(join(sb.home, ".agents", "skills", "caveman", "SKILL.md"), "# changed\n");

    const err = captureStderr();
    try {
      assert.equal(await push(quiet), ExitCode.Conflict);
    } finally {
      err.restore();
    }
    assert.equal(
      pushAttempts(sb.remote),
      3,
      `the remote counted the pushes it refused (counter: ${sb.remote}/push-attempts)`,
    );
    assert.match(err.lines(), /after 3 attempts/);
    assert.equal(remoteCommitCount(sb.remote), before);
  } finally {
    sb.cleanup();
  }
});

// The loop's other exit: the remote genuinely moved, and onto bytes this machine also changed.
// Rebasing that is a decision, so push must hand it to `sync` rather than pick a side.
//
// The advice has to be followable, which is what the last two assertions are for. A rebase left
// in progress leaves unmerged index entries, and a rebase merely aborted leaves the branch a
// commit ahead of origin — `pull --ff-only` refuses both, and that is the pull `sync` AND the
// SessionStart `apply` each open with. Either way the clone wedges every later run.
test("a push onto an incompatibly moved remote stops and points at sync", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    commitToRemote(sb.remote, "skills/caveman/SKILL.md", "# from another machine\n");
    writeFileSync(join(sb.home, ".agents", "skills", "caveman", "SKILL.md"), "# from here\n");

    const err = captureStderr();
    try {
      assert.equal(await push(quiet), ExitCode.Conflict);
    } finally {
      err.restore();
    }
    assert.match(err.lines(), /could not be rebased automatically/);
    assert.match(err.lines(), /agentbase sync/);

    assert.equal(worktreeStatus(envRepo(sb.home)), "", "the clone must not be left mid-rebase");
    // and the pointed-at command actually runs: `a` keeps this machine's bytes
    assert.equal(await sync({}, quiet, answers("a")), ExitCode.Clean);
    assert.equal(remoteFile(sb.remote, "skills/caveman/SKILL.md"), "# from here\n");
  } finally {
    sb.cleanup();
  }
});

test("push before init exits 4 rather than guessing a repo", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    assert.equal(await push(quiet), 4);
  } finally {
    sb.cleanup();
  }
});

// The union guarantee, from the other machine's point of view. Before this, a push from a
// second device mirrored ITS store over the repo and deleted every skill only the first one
// had. Removal is `--prune`, deliberately never this path. → repo.writeSkillBytes
test("a skill this machine lacks survives someone else's push, bytes and lock ref both", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    assert.ok(remoteFiles(sb.remote).includes("skills/caveman/SKILL.md"));

    // stand in for "the other machine does not have caveman"
    const { rmSync } = await import("node:fs");
    rmSync(join(sb.home, ".agents", "skills", "caveman"), { recursive: true, force: true });
    assert.equal(await push(quiet), 0);

    assert.ok(remoteFiles(sb.remote).includes("skills/caveman/SKILL.md"));
    const lock = JSON.parse(readFileSync(join(sb.home, ".agentbase", "env", "agentbase.lock.json"), "utf8"));
    assert.ok(
      lock.skills.some((s: { name: string }) => s.name === "caveman"),
      "bytes without a lock ref are invisible to a fresh machine",
    );
  } finally {
    sb.cleanup();
  }
});

// The other half of the retry budget: what the machine is left holding once it is spent.
//
// The commit is already built when the loop starts, so an exhausted budget leaves it on the
// branch and unpublished. `commitAll` then finds the tree unchanged on every later run and
// reports "nothing to commit — already in sync" — exit 0, forever, over an edit no other
// machine will ever see. The wedge is silent, which is what makes it worth a test.
test("a commit stranded by an exhausted retry budget is published by the next push", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    const before = remoteCommitCount(sb.remote);

    rejectPushes(sb.remote);
    writeFileSync(join(sb.home, ".agents", "skills", "caveman", "SKILL.md"), "# changed\n");
    const err = captureStderr();
    try {
      assert.equal(await push(quiet), ExitCode.Conflict);
    } finally {
      err.restore();
    }
    assert.equal(remoteCommitCount(sb.remote), before, "nothing reached the remote");

    // The remote recovers. Nothing on this machine changed in between, so the commit built
    // above is the only copy of that edit.
    allowPushes(sb.remote);
    assert.equal(await push(quiet), ExitCode.Clean);
    assert.equal(remoteCommitCount(sb.remote), before + 1, "the stranded commit was never sent");
    assert.match(remoteFile(sb.remote, "skills/caveman/SKILL.md"), /# changed/);
  } finally {
    sb.cleanup();
  }
});
