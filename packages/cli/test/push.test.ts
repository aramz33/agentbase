import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { init } from "../src/commands/init.js";
import { push } from "../src/commands/push.js";
import { sandbox, seedStore, remoteFiles, remoteMode, remoteCommitCount, quiet } from "./helpers.js";

const lockOf = (home: string) =>
  JSON.parse(readFileSync(join(home, ".agentbase", "env", "agentbase.lock.json"), "utf8"));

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

test("a second push with no changes commits nothing", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    const before = remoteCommitCount(sb.remote);

    assert.equal(await push(quiet), 0);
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
    writeFileSync(
      join(sb.home, ".agents", "skills", "leaky", "SKILL.md"),
      "token: ghp_aB3xY9zQ7mK2pL5vN8rT4wS6dF1gH0jC2eR\n",
    );

    assert.equal(await push(quiet), 3);
    assert.equal(remoteCommitCount(sb.remote), before);
    assert.equal(remoteFiles(sb.remote).some((f) => f.startsWith("skills/leaky/")), false);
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
