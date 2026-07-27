import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  statSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { git, ExitCode } from "@agentbase/core";
import { init } from "../src/commands/init.js";
import { push } from "../src/commands/push.js";
import { apply } from "../src/commands/apply.js";
import { sandbox, seedStore, secondHome, quiet , noPackages, pkgRecorder } from "./helpers.js";

/** Collects the command's stdout lines so a plan can be asserted on. */
function recorder(): { lines: string[]; log: (s: string) => void } {
  const lines: string[] = [];
  return { lines, log: (s: string) => lines.push(s) };
}

/** Device A: seed, init, push. Then switch to a fresh device B pointed at the same remote. */
async function pushedFromA(sb: ReturnType<typeof sandbox>): Promise<string> {
  seedStore(sb.home);
  await init({ repo: sb.remote }, quiet);
  await push(quiet);
  const b = secondHome(sb);
  await init({ repo: sb.remote }, quiet);
  return b;
}

test("a fresh machine reconstructs the store from the repo", async () => {
  const sb = sandbox();
  try {
    const b = await pushedFromA(sb);
    const skills = join(b, ".agents", "skills");

    assert.equal(await apply({}, quiet, noPackages), ExitCode.Clean);

    for (const name of ["caveman", "humanizer", "research-lookup"]) {
      assert.ok(existsSync(join(skills, name, "SKILL.md")), `${name} missing`);
    }
    // per-machine dirs never entered the repo, so they cannot come back out of it
    assert.equal(existsSync(join(skills, "learned")), false);

    // ~/.claude/skills is a link layer over the store
    assert.equal(
      realpathSync(join(b, ".claude", "skills", "caveman")),
      realpathSync(join(skills, "caveman")),
    );
  } finally {
    sb.cleanup();
  }
});

test("the executable bit survives the round trip", async () => {
  const sb = sandbox();
  try {
    const b = await pushedFromA(sb);
    await apply({}, quiet, noPackages);
    const script = join(b, ".agents", "skills", "research-lookup", "scripts", "lookup.py");
    assert.equal(statSync(script).mode & 0o777, 0o755);
  } finally {
    sb.cleanup();
  }
});

test("applying twice is a no-op — the baseline was recorded", async () => {
  // The second run is the one that matters: if apply does not persist what it wrote, every
  // skill reads `collision` next time and the device never converges. → LOG 2026-07-27
  const sb = sandbox();
  try {
    const b = await pushedFromA(sb);
    await apply({}, quiet, noPackages);
    assert.ok(existsSync(join(b, ".agentbase", "result-manifest.json")));

    const r = recorder();
    assert.equal(await apply({}, r.log, noPackages), ExitCode.Clean);
    assert.ok(r.lines.some((l) => l.includes("nothing to do")), r.lines.join("\n"));
  } finally {
    sb.cleanup();
  }
});

test("--dry-run reports the plan, writes nothing, and exits 1 when non-empty", async () => {
  const sb = sandbox();
  try {
    const b = await pushedFromA(sb);
    const r = recorder();

    assert.equal(await apply({ dryRun: true }, r.log, noPackages), ExitCode.Drift);
    assert.ok(r.lines.some((l) => l.includes("+ install") && l.includes("caveman")));
    assert.equal(existsSync(join(b, ".agents", "skills", "caveman")), false);
    assert.equal(existsSync(join(b, ".agentbase", "result-manifest.json")), false);
  } finally {
    sb.cleanup();
  }
});

test("divergent bytes with no baseline are skipped, never clobbered", async () => {
  const sb = sandbox();
  try {
    const b = await pushedFromA(sb);
    const mine = join(b, ".agents", "skills", "caveman");
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, "SKILL.md"), "# my own caveman\n");

    const r = recorder();
    assert.equal(await apply({}, r.log, noPackages), ExitCode.Drift);
    assert.equal(readFileSync(join(mine, "SKILL.md"), "utf8"), "# my own caveman\n");
    assert.ok(r.lines.some((l) => l.includes("skip") && l.includes("caveman")), r.lines.join("\n"));
  } finally {
    sb.cleanup();
  }
});

test("a diverged remote halts the apply instead of writing a stale lock", async () => {
  const sb = sandbox();
  try {
    const b = await pushedFromA(sb);

    // B commits locally while A pushes → the histories diverge, so --ff-only must refuse
    const envRepo = join(b, ".agentbase", "env");
    writeFileSync(join(envRepo, "local.txt"), "b was here\n");
    await git.commitAll(envRepo, "local divergence");

    process.env.HOME = sb.home;
    writeFileSync(join(sb.home, ".agents", "skills", "caveman", "SKILL.md"), "# updated on A\n");
    await push(quiet);

    process.env.HOME = b;
    assert.equal(await apply({}, quiet, noPackages), ExitCode.Conflict);
    assert.equal(existsSync(join(b, ".agents", "skills", "caveman")), false);
  } finally {
    sb.cleanup();
  }
});

// seedStore has always shipped a skill carrying a nested repo, but nothing had ever driven one
// into the state where apply wants to WRITE it — and that is the only state where the swap
// would destroy the repo, so it is the only state where the skip means anything.
test("a skill that grew a nested git repo is skipped, not overwritten", async () => {
  const sb = sandbox();
  try {
    const b = await pushedFromA(sb);
    const humanizer = join(b, ".agents", "skills", "humanizer");
    await apply({}, quiet, noPackages);

    // `.git` is excluded from the fingerprint, so adding one leaves the pristine verdict intact
    mkdirSync(join(humanizer, ".git"), { recursive: true });
    writeFileSync(join(humanizer, ".git", "config"), "[core]\n");

    process.env.HOME = sb.home;
    writeFileSync(join(sb.home, ".agents", "skills", "humanizer", "SKILL.md"), "# updated on A\n");
    await push(quiet);

    process.env.HOME = b;
    const r = recorder();
    assert.equal(await apply({}, r.log, noPackages), ExitCode.Drift);

    assert.ok(
      r.lines.some((l) => l.includes("humanizer") && l.includes("nested git")),
      r.lines.join("\n"),
    );
    assert.equal(readFileSync(join(humanizer, "SKILL.md"), "utf8"), "# humanizer\n");
    assert.ok(existsSync(join(humanizer, ".git", "config")), "the nested repo must still be there");
  } finally {
    sb.cleanup();
  }
});

// The link layer's two refusals are unit-tested on their own, but nothing proved they reach the
// exit code. Silently exiting 0 here would tell a script the machine converged when two of its
// skills are not actually linked.
test("a link apply refuses to take over is reported and exits 1", async () => {
  const sb = sandbox();
  try {
    const b = await pushedFromA(sb);
    const claudeSkills = join(b, ".claude", "skills");
    mkdirSync(claudeSkills, { recursive: true });

    // someone else's link: points at neither store, so it is not ours to repoint
    const foreign = join(b, "elsewhere", "caveman");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# lives in a vault\n");
    symlinkSync(foreign, join(claudeSkills, "caveman"));

    // a real directory whose bytes differ from the store copy
    mkdirSync(join(claudeSkills, "research-lookup"), { recursive: true });
    writeFileSync(join(claudeSkills, "research-lookup", "SKILL.md"), "# my own copy\n");

    const r = recorder();
    assert.equal(await apply({}, r.log, noPackages), ExitCode.Drift);

    assert.ok(r.lines.some((l) => l.includes("caveman") && l.includes("foreign")), r.lines.join("\n"));
    assert.ok(
      r.lines.some((l) => l.includes("research-lookup") && l.includes("divergent")),
      r.lines.join("\n"),
    );
    // and neither was taken over
    assert.equal(realpathSync(join(claudeSkills, "caveman")), realpathSync(foreign));
    assert.equal(
      readFileSync(join(claudeSkills, "research-lookup", "SKILL.md"), "utf8"),
      "# my own copy\n",
    );
  } finally {
    sb.cleanup();
  }
});

test("apply before init exits 4 rather than guessing a repo", async () => {
  const sb = sandbox();
  try {
    assert.equal(await apply({}, quiet, noPackages), ExitCode.Error);
  } finally {
    sb.cleanup();
  }
});

test("a fresh device replays marketplaces before plugins, and never on a dry run", async () => {
  const sb = sandbox();
  try {
    await pushedFromA(sb);

    const dry = pkgRecorder();
    await apply({ dryRun: true }, quiet, dry.runner);
    assert.deepEqual(dry.calls, [], "a dry run must not install anything");

    const r = pkgRecorder();
    await apply({}, quiet, r.runner);
    // marketplace first — a plugin cannot install from one the machine has not registered
    assert.deepEqual(r.calls, [
      "mkt https://example.invalid/official.git",
      "plugin context7@official",
    ]);
    // idempotency is the real CLI's doing (it writes installed_plugins.json, a stub cannot),
    // so it is proved against the pure planner instead → apply-plan.test.ts
  } finally {
    sb.cleanup();
  }
});
