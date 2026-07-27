import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, utimesSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ExitCode } from "@agentbase/core";
import { init } from "../src/commands/init.js";
import { push } from "../src/commands/push.js";
import { apply } from "../src/commands/apply.js";
import { sync } from "../src/commands/sync.js";
import {
  sandbox,
  seedStore,
  secondHome,
  remoteFiles,
  remoteCommitCount,
  envRepo,
  worktreeStatus,
  LIVE_TOKEN,
  quiet,
  noPackages,
} from "./helpers.js";

/** Feeds the picker a fixed script; fails loudly if it asks more than it was told. */
function answers(...script: string[]): (q: string) => Promise<string> {
  const queue = [...script];
  return async (q: string) => {
    const next = queue.shift();
    assert.notEqual(next, undefined, `picker asked an unscripted question: ${q}`);
    return next as string;
  };
}

const at = (path: string, iso: string): void => {
  const t = new Date(iso);
  utimesSync(path, t, t);
};

/**
 * Device A pushes, then device B diverges on `caveman` — different bytes, no baseline, which
 * is exactly the `collision` the file reconciler refuses to resolve.
 */
async function divergedB(sb: ReturnType<typeof sandbox>, mineNewer: boolean): Promise<string> {
  seedStore(sb.home);
  const aSkill = join(sb.home, ".agents", "skills", "caveman", "SKILL.md");
  at(aSkill, "2026-07-27T12:00:00.000Z");
  await init({ repo: sb.remote }, quiet);
  await push(quiet);

  const b = secondHome(sb);
  await init({ repo: sb.remote }, quiet);
  const mine = join(b, ".agents", "skills", "caveman");
  mkdirSync(mine, { recursive: true });
  writeFileSync(join(mine, "SKILL.md"), "# B's own caveman\n");
  at(join(mine, "SKILL.md"), mineNewer ? "2026-07-27T18:00:00.000Z" : "2026-07-27T06:00:00.000Z");
  return b;
}

test("apply leaves the collision, sync resolves it by taking theirs", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, false); // theirs is newer
    const mine = join(b, ".agents", "skills", "caveman", "SKILL.md");

    assert.equal(await apply({}, quiet, noPackages), ExitCode.Drift);
    assert.equal(readFileSync(mine, "utf8"), "# B's own caveman\n", "apply must never clobber");

    // enter = accept the newest-wins default, which here is theirs
    assert.equal(await sync({}, quiet, answers("", "n")), ExitCode.Clean);
    assert.notEqual(readFileSync(mine, "utf8"), "# B's own caveman\n");

    // the baseline was recorded, so the conflict does not come back
    assert.equal(await sync({}, quiet, answers()), ExitCode.Clean);
  } finally {
    sb.cleanup();
  }
});

test("keeping mine publishes B's bytes to the store and rebaselines", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, true); // mine is newer
    const mine = join(b, ".agents", "skills", "caveman", "SKILL.md");
    await apply({}, quiet, noPackages);

    assert.equal(await sync({}, quiet, answers("", "n")), ExitCode.Clean);

    assert.equal(readFileSync(mine, "utf8"), "# B's own caveman\n", "my side must survive");
    const remote = join(sb.remote);
    assert.ok(remoteFiles(remote).includes("skills/caveman/SKILL.md"));
    assert.equal(await sync({}, quiet, answers()), ExitCode.Clean);
  } finally {
    sb.cleanup();
  }
});

test("home-only skills are listed once and published only when asked", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, false);
    await apply({}, quiet, noPackages);
    const only = join(b, ".agents", "skills", "home-only");
    mkdirSync(only, { recursive: true });
    writeFileSync(join(only, "SKILL.md"), "# only on B\n");

    // decline first: the store must not grow
    assert.equal(await sync({}, quiet, answers("s", "n")), ExitCode.Clean);
    assert.equal(remoteFiles(sb.remote).some((f) => f.startsWith("skills/home-only/")), false);

    // then accept
    assert.equal(await sync({}, quiet, answers("s", "y")), ExitCode.Clean);
    assert.ok(remoteFiles(sb.remote).includes("skills/home-only/SKILL.md"));

    // and it is referenced by the lock, not just present as bytes
    const lock = JSON.parse(
      readFileSync(join(b, ".agentbase", "env", "agentbase.lock.json"), "utf8"),
    );
    assert.ok(lock.skills.some((s: { name: string }) => s.name === "home-only"));
    // A's skills are still there — the union push held
    assert.ok(lock.skills.some((s: { name: string }) => s.name === "humanizer"));
  } finally {
    sb.cleanup();
  }
});

test("--newest resolves conflicts unattended but never publishes", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, true);
    await apply({}, quiet, noPackages);
    const only = join(b, ".agents", "skills", "home-only");
    mkdirSync(only, { recursive: true });
    writeFileSync(join(only, "SKILL.md"), "# only on B\n");

    assert.equal(await sync({ newest: true }, quiet), ExitCode.Clean);

    assert.equal(
      readFileSync(join(b, ".agents", "skills", "caveman", "SKILL.md"), "utf8"),
      "# B's own caveman\n",
    );
    assert.equal(
      remoteFiles(sb.remote).some((f) => f.startsWith("skills/home-only/")),
      false,
      "publishing is opt-in, --newest must not decide what to share",
    );
  } finally {
    sb.cleanup();
  }
});

// Unlike push, sync writes the skill bytes into the env clone BEFORE the gate reads them, so a
// hit that only returns leaves that write behind. The gate re-scans the whole tree every run,
// so the leftover then blocks every later sync and push — over a skill nobody just touched, and
// with no message saying where the block comes from. Exit 3 is right; the dirty clone is not.
test("a secret blocks the sync with exit 3 and leaves the env repo as it found it", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, true); // mine is newer, so the picker's `a` publishes my bytes
    await apply({}, quiet, noPackages);
    writeFileSync(join(b, ".agents", "skills", "caveman", "creds.md"), `token: ${LIVE_TOKEN}\n`);
    const before = remoteCommitCount(sb.remote);

    assert.equal(await sync({}, quiet, answers("a")), ExitCode.SecretBlocked);

    assert.equal(remoteCommitCount(sb.remote), before, "nothing may be committed");
    assert.equal(
      worktreeStatus(envRepo(b)),
      "",
      "a blocked sync must revert its own write, or it wedges every later run",
    );
  } finally {
    sb.cleanup();
  }
});

test("sync before init exits rather than guessing a repo", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    assert.equal(await sync({}, quiet, answers()), ExitCode.Error);
    assert.equal(existsSync(join(sb.home, ".agentbase", "result-manifest.json")), false);
  } finally {
    sb.cleanup();
  }
});
