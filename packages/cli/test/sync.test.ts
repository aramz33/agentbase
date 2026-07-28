import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExitCode, store } from "@agentbase/core";
import { init } from "../src/commands/init.js";
import { push } from "../src/commands/push.js";
import { apply } from "../src/commands/apply.js";
import { sync } from "../src/commands/sync.js";
import {
  sandbox,
  seedStore,
  secondHome,
  answers,
  remoteFiles,
  remoteFile,
  remoteCommitCount,
  envRepo,
  worktreeStatus,
  LIVE_TOKEN,
  quiet,
  recorder,
  noPackages,
} from "./helpers.js";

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

/**
 * The suite itself runs non-TTY, so `sync` with no injected `ask` is the real unattended shape —
 * the one that used to print its question into a closed stdin and exit 0. Nothing else in this
 * file omits `answers()`, which is why the bug survived a green suite.
 */
test("sync refuses a non-TTY instead of prompting into the void", async () => {
  const sb = sandbox();
  try {
    await divergedB(sb, true);
    await apply({}, quiet, noPackages);

    assert.equal(await sync({}, quiet), ExitCode.Conflict);
    assert.equal(
      existsSync(join(sb.home, ".agentbase", "lock")),
      false,
      "refused before the mutex, so no later run is wedged",
    );

    // and the documented unattended path still works on the same conflict
    assert.equal(await sync({ newest: true }, quiet), ExitCode.Clean);
  } finally {
    sb.cleanup();
  }
});

test("the refusal does not wait for a conflict to exist", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    // nothing to resolve at all — a guard that only fires on the runs that happen to conflict
    // is silent for weeks, then wrong on the one session that mattered
    assert.equal(await sync({}, quiet), ExitCode.Conflict);
  } finally {
    sb.cleanup();
  }
});

// `enter` is the default path, already covered above. These are the explicit keys, and the
// point of them is that they must beat the default — otherwise the picker is an expensive way
// to print what newest-wins was going to do anyway.
test("`a` keeps mine even when theirs is the newer side", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, false); // theirs is newer, so the default points at theirs
    await apply({}, quiet, noPackages);
    const mine = join(b, ".agents", "skills", "caveman", "SKILL.md");

    assert.equal(await sync({}, quiet, answers("a")), ExitCode.Clean);

    assert.equal(readFileSync(mine, "utf8"), "# B's own caveman\n", "my side must survive");
    assert.equal(remoteFile(sb.remote, "skills/caveman/SKILL.md"), "# B's own caveman\n");
    assert.equal(await sync({}, quiet, answers()), ExitCode.Clean, "the choice must stick");
  } finally {
    sb.cleanup();
  }
});

test("`b` takes theirs even when mine is the newer side", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, true); // mine is newer, so the default points at mine
    await apply({}, quiet, noPackages);
    const mine = join(b, ".agents", "skills", "caveman", "SKILL.md");

    assert.equal(await sync({}, quiet, answers("b")), ExitCode.Clean);

    assert.equal(readFileSync(mine, "utf8"), "# caveman\n", "A's bytes must have won");
    assert.equal(await sync({}, quiet, answers()), ExitCode.Clean, "the choice must stick");
  } finally {
    sb.cleanup();
  }
});

test("`d` and an unknown key re-prompt rather than decide", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, false); // theirs is newer: falling through would erase mine
    await apply({}, quiet, noPackages);
    const mine = join(b, ".agents", "skills", "caveman", "SKILL.md");

    // `d` prints a diff, `z` is not a key. Both must loop back, leaving the `a` behind them to
    // decide. Either one falling through to the default would take theirs and lose my bytes.
    assert.equal(await sync({}, quiet, answers("d", "z", "a")), ExitCode.Clean);

    assert.equal(readFileSync(mine, "utf8"), "# B's own caveman\n");
  } finally {
    sb.cleanup();
  }
});

/**
 * sync.ts documents this as the reason the diff key ignores the exit code. It is the one claim
 * in that file resting on git's behaviour rather than on ours, so it is asserted rather than
 * trusted: were git to stop exiting 1 here, the comment would be the thing that is wrong.
 */
test("git diff --no-index exits 1 on a difference, which is every conflict", () => {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-diff-"));
  try {
    writeFileSync(join(dir, "mine"), "a\n");
    writeFileSync(join(dir, "theirs"), "b\n");
    const differs = spawnSync("git", ["diff", "--no-index", join(dir, "theirs"), join(dir, "mine")]);
    assert.equal(differs.status, 1);
    const same = spawnSync("git", ["diff", "--no-index", join(dir, "mine"), join(dir, "mine")]);
    assert.equal(same.status, 0, "and 0 when they match — so 1 really does mean `differs`");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("publish `pick` decides skill by skill", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, false);
    await apply({}, quiet, noPackages);
    for (const name of ["home-only-a", "home-only-b"]) {
      mkdirSync(join(b, ".agents", "skills", name), { recursive: true });
      writeFileSync(join(b, ".agents", "skills", name, "SKILL.md"), `# ${name}\n`);
    }

    // skip the conflict, then answer the two publish rows independently
    assert.equal(await sync({}, quiet, answers("s", "pick", "y", "n")), ExitCode.Clean);

    const tracked = remoteFiles(sb.remote);
    assert.ok(tracked.includes("skills/home-only-a/SKILL.md"));
    assert.equal(
      tracked.some((f) => f.startsWith("skills/home-only-b/")),
      false,
      "`pick` that published everything would be `y` with extra keystrokes",
    );
  } finally {
    sb.cleanup();
  }
});

// sync builds its side of the lock from skills alone — it hands `mergeUnion` a build with
// empty plugins and marketplaces — so on this path both sections can only come from what the
// repo already held. If the union ever stopped carrying them, resolving one skill conflict
// would silently strip every plugin the fleet knew about.
test("a sync that publishes keeps the plugins and marketplaces it never built", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, true);
    await apply({}, quiet, noPackages);

    assert.equal(await sync({}, quiet, answers("a")), ExitCode.Clean);

    const lock = JSON.parse(readFileSync(join(envRepo(b), "agentbase.lock.json"), "utf8"));
    assert.deepEqual(
      lock.plugins.map((p: { name: string; marketplace: string }) => `${p.name}@${p.marketplace}`),
      ["context7@official"],
    );
    assert.deepEqual(
      lock.marketplaces.map((m: { name: string }) => m.name),
      ["official"],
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

/**
 * The rollback undoes the REPO write. It cannot undo the swaps — those bytes are already on
 * this machine — and the baseline that describes them is written by the very call the early
 * return skipped. A baseline naming bytes that are no longer on disk is the definition of
 * `forked`: apply guards the skill and refuses it from then on, while the run that caused it
 * reported "nothing was committed".
 */
test("a blocked sync keeps the baselines for the swaps it already made", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    // B installs A's caveman (baseline = v1), then hand-edits it → forked, so it reaches sync
    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);
    const edited = join(b, ".agents", "skills", "caveman", "SKILL.md");
    writeFileSync(edited, "# B's edit\n");
    // pinned on both sides: left at real mtimes the two land in the same millisecond often
    // enough to flip the newest-wins default between "mine" and "no usable timestamps", which
    // makes the run's branch coverage — and one day an assertion — a coin toss
    at(edited, "2026-07-27T18:00:00.000Z");

    // A moves the bytes on, so "take theirs" lands something B's baseline does not name
    process.env.HOME = sb.home;
    const aSkill = join(sb.home, ".agents", "skills", "caveman", "SKILL.md");
    writeFileSync(aSkill, "# A v2\n");
    at(aSkill, "2026-07-27T12:00:00.000Z");
    await push(quiet);
    process.env.HOME = b;

    mkdirSync(join(b, ".agents", "skills", "leaky"), { recursive: true });
    writeFileSync(join(b, ".agents", "skills", "leaky", "SKILL.md"), `token: ${LIVE_TOKEN}\n`);

    // take theirs on the conflict, then publish — which is what trips the gate
    assert.equal(await sync({}, quiet, answers("b", "y")), ExitCode.SecretBlocked);

    const disk = join(b, ".agents", "skills", "caveman");
    assert.equal(readFileSync(join(disk, "SKILL.md"), "utf8"), "# A v2\n", "the swap stands");
    const applied = JSON.parse(
      readFileSync(join(b, ".agentbase", "result-manifest.json"), "utf8"),
    ) as { lastApplied: Record<string, string> };
    assert.equal(
      applied.lastApplied.caveman,
      store.hashSkillDir(disk),
      "a baseline that does not describe the bytes on disk reads as a fork from then on",
    );
  } finally {
    sb.cleanup();
  }
});

/**
 * sync hands `lockfile.build` an empty plugin list and lets the union carry the section over
 * from the repo — deliberately, because `push` owns that section and a second writer of it is
 * exactly what "composes on apply's plan, never reclassifies" rules out. So the machine's own
 * plugins stay unshared until a push happens, and until now nothing said so.
 */
test("sync names the plugins the lock does not carry instead of publishing them", async () => {
  const sb = sandbox();
  try {
    const b = await divergedB(sb, true);
    await apply({}, quiet, noPackages);
    mkdirSync(join(b, ".claude", "plugins"), { recursive: true });
    writeFileSync(
      join(b, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "ponytail@official": [
            { scope: "user", installPath: "/abs/p", version: "1", gitCommitSha: "abc1234" },
          ],
        },
      }),
    );

    const r = recorder();
    assert.equal(await sync({}, r.log, answers("a")), ExitCode.Clean);

    assert.match(r.lines.join("\n"), /1 plugin\(s\) not in the lock/);
    assert.match(r.lines.join("\n"), /agentbase push/);
    // and it stayed a note: the lock's plugin section is still push's alone
    const lock = JSON.parse(readFileSync(join(envRepo(b), "agentbase.lock.json"), "utf8"));
    assert.deepEqual(
      lock.plugins.map((p: { name: string }) => p.name),
      ["context7"],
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
