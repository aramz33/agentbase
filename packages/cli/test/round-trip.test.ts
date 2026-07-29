// The whole loop, both directions: A publishes, B joins and publishes back, A picks up what B
// added without losing its own. Every other two-machine test switches to B and ends there,
// so the return leg — the one `mergeUnion` exists for — was asserted nowhere.
// → wiki/dev-setup.md, "the union push proving itself"
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ExitCode } from "@agentbase/core";
import { init } from "../src/commands/init.js";
import { sync } from "../src/commands/sync.js";
import { push } from "../src/commands/push.js";
import { apply } from "../src/commands/apply.js";
import { status } from "../src/commands/status.js";
import {
  sandbox,
  seedStore,
  secondHome,
  useHome,
  remoteFile,
  remoteFiles,
  rejectPushes,
  allowPushes,
  answers,
  quiet,
  recorder,
  noPackages,
} from "./helpers.js";

const A_SKILLS = ["caveman", "humanizer", "research-lookup"];

function skillDir(home: string, name: string): string {
  return join(home, ".agents", "skills", name);
}

function writeSkill(home: string, name: string, body: string): void {
  mkdirSync(skillDir(home, name), { recursive: true });
  writeFileSync(join(skillDir(home, name), "SKILL.md"), body);
}

/** the typed confirmation is this machine's own name, so a test has to read it back */
function machineId(home: string): string {
  const cfg = readFileSync(join(home, ".agentbase", "config.json"), "utf8");
  return (JSON.parse(cfg) as { machineId: string }).machineId;
}

interface PublishedLock {
  skills: { name: string }[];
  deletions: { name: string }[];
}

/**
 * Parsed, never grepped: a tombstone carries the deleted skill's name, so a substring check
 * for it reads a correct prune as a failed one.
 */
const publishedLock = (remote: string): PublishedLock =>
  JSON.parse(remoteFile(remote, "agentbase.lock.json")) as PublishedLock;

const publishes = (remote: string, name: string): boolean =>
  publishedLock(remote).skills.some((s) => s.name === name);

test("A publishes, B publishes back, A gains B's skill and keeps its own", async () => {
  const sb = sandbox();
  try {
    // ---- A: the machine that seeds the repo
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    assert.equal(await push(quiet), ExitCode.Clean);

    // ---- B: a machine that is NOT empty and publishes before it applies. This is the case
    // union-safe push exists for: B's lock is built from B's store alone, so a wholesale
    // write would drop every skill only A holds.
    const b = secondHome(sb);
    writeSkill(b, "b-only", "# authored on B\n");
    await init({ repo: sb.remote }, quiet);
    assert.equal(await push(quiet), ExitCode.Clean);

    const published = remoteFile(sb.remote, "agentbase.lock.json");
    for (const name of A_SKILLS) {
      assert.ok(published.includes(`"${name}"`), `B's push dropped ${name} from the lock`);
    }
    assert.ok(published.includes('"b-only"'), "B's own skill never reached the lock");

    // B catches up on what A had
    assert.equal(await apply({}, quiet, noPackages), ExitCode.Clean);
    for (const name of A_SKILLS) {
      assert.ok(existsSync(join(skillDir(b, name), "SKILL.md")), `B never received ${name}`);
    }

    // ---- back on A: the return leg
    useHome(sb.home);
    assert.equal(await apply({}, quiet, noPackages), ExitCode.Clean);

    assert.equal(
      existsSync(join(skillDir(sb.home, "b-only"), "SKILL.md")),
      true,
      "A never received B's skill",
    );
    for (const name of A_SKILLS) {
      assert.ok(existsSync(join(skillDir(sb.home, name), "SKILL.md")), `A lost its own ${name}`);
    }

    // and the loop is closed: nothing left to do on either side
    const r = recorder();
    assert.equal(await apply({}, r.log, noPackages), ExitCode.Clean);
    assert.ok(
      r.lines.some((l) => l.startsWith("plan") && l.includes("nothing to do")),
      `A's second apply still planned work: ${r.lines.join(" | ")}`,
    );
  } finally {
    sb.cleanup();
  }
});

/**
 * The hole the audit found, closed end to end: before tombstones, `mergeUnion` + local-wins
 * meant a skill deleted on A came back on the next apply, forever.
 *
 * The load-bearing step is B's push BEFORE B prunes — B still holds the bytes and its baseline,
 * so a naive union would re-publish exactly what A just removed.
 */
test("a skill deleted on A is gone from B after one round trip, and never resurrects", async () => {
  const sb = sandbox();
  try {
    // ---- A publishes, B joins, applies (so it owns baselines) and adds one of its own
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    assert.equal(await push(quiet), ExitCode.Clean);

    const b = secondHome(sb);
    writeSkill(b, "b-only", "# authored on B\n");
    await init({ repo: sb.remote }, quiet);
    assert.equal(await apply({}, quiet, noPackages), ExitCode.Clean);
    assert.equal(await push(quiet), ExitCode.Clean);

    // ---- A deletes a skill by hand, the way anyone deletes one
    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });

    // a plain push names it and does nothing — deleting everywhere is never implicit
    const r = recorder();
    assert.equal(await push(r.log), ExitCode.Clean);
    assert.ok(
      r.lines.some((l) => l.includes("deleted here") && l.includes("--prune")),
      `a deliberate deletion went unmentioned: ${r.lines.join(" | ")}`,
    );
    assert.ok(publishes(sb.remote, "caveman"), "a bare push must not publish deletions");

    // ---- A publishes the deletion
    assert.equal(
      await push(quiet, { prune: true, confirm: machineId(sb.home) }),
      ExitCode.Clean,
    );
    assert.ok(!publishes(sb.remote, "caveman"), "the ref survived the tombstone");
    // the LOCK is not enough: the tombstone hides the ref whether or not the bytes went away,
    // and bytes left behind keep the skill re-referencable by whoever pushes next
    assert.ok(
      !remoteFiles(sb.remote).some((f) => f.startsWith("skills/caveman/")),
      "the bytes stayed in the shared repo",
    );

    // ---- B: the additive path reports it and removes nothing. This is the hook path.
    useHome(b);
    const r2 = recorder();
    assert.equal(await apply({}, r2.log, noPackages), ExitCode.Clean);
    assert.ok(r2.lines.some((l) => l.startsWith("prune") && l.includes("1 pending")));
    assert.ok(
      existsSync(join(skillDir(b, "caveman"), "SKILL.md")),
      "apply deleted without being asked — the auto path must stay additive",
    );

    // THE resurrection case: B pushes while it still holds the bytes and the baseline
    assert.equal(await push(quiet), ExitCode.Clean);
    assert.ok(!publishes(sb.remote, "caveman"), "B's push resurrected the deletion");

    // ---- B prunes deliberately, and only then are the bytes gone
    assert.equal(
      await apply({ prune: true, confirm: machineId(b) }, quiet, noPackages),
      ExitCode.Clean,
    );
    assert.ok(!existsSync(skillDir(b, "caveman")), "prune left the bytes behind");
    assert.ok(
      existsSync(join(skillDir(b, "b-only"), "SKILL.md")),
      "a skill that was never part of the deletion must survive it",
    );
  } finally {
    sb.cleanup();
  }
});

test("a wrong --confirm removes nothing", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });

    assert.equal(await push(quiet, { prune: true, confirm: "not-this-machine" }), ExitCode.Conflict);
    assert.ok(
      publishes(sb.remote, "caveman"),
      "a refused confirmation still published the tombstone",
    );
  } finally {
    sb.cleanup();
  }
});

/**
 * A name that comes back is not the thing that was buried: after a prune the baseline is gone,
 * so the machine holds new bytes under a reused name. Suppressing those forever would make a
 * deletion permanent vocabulary rather than an act.
 */
test("re-creating a deleted skill retires its tombstone", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    await apply({}, quiet, noPackages);

    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    assert.equal(await push(quiet, { prune: true, confirm: machineId(sb.home) }), ExitCode.Clean);
    assert.ok(!publishes(sb.remote, "caveman"));

    writeSkill(sb.home, "caveman", "# a different caveman entirely\n");
    assert.equal(await push(quiet), ExitCode.Clean);

    assert.ok(publishes(sb.remote, "caveman"), "the re-created skill never published");
    assert.deepEqual(publishedLock(sb.remote).deletions, [], "the tombstone outlived what it buried");
  } finally {
    sb.cleanup();
  }
});

/**
 * `sync` is the lock's second writer, and the one command that never says "delete". A
 * tombstoned skill is absent from the lock's refs, so it reads as "exists only here" — the
 * publish prompt would hand back exactly what was just removed.
 */
test("sync cannot publish a deletion back", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    // A prunes while B still holds the bytes and its baseline
    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    assert.equal(await push(quiet, { prune: true, confirm: machineId(sb.home) }), ExitCode.Clean);

    // B syncs and says yes to everything on offer
    useHome(b);
    assert.equal(await sync({}, quiet, answers("y")), ExitCode.Clean);

    assert.ok(!publishes(sb.remote, "caveman"), "sync published a skill the lock says was deleted");
  } finally {
    sb.cleanup();
  }
});

/**
 * `wiki/tui-screens.md`: non-TTY without `--confirm` refuses and does not act, exit 2. Every
 * other prune test passes `confirm`, which short-circuits before the TTY check is consulted.
 */
test("a destructive path with no confirm and no terminal refuses, both directions", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });

    // the suite runs non-TTY, so omitting `confirm` IS the unattended case
    assert.equal(await push(quiet, { prune: true }), ExitCode.Conflict);
    assert.ok(publishes(sb.remote, "caveman"), "an unconfirmed push still published the deletion");

    // ---- the receiving half needs a machine that holds the skill WITH its baseline. Recreating
    // the name by hand will not do: no baseline means new content, which `apply --prune` is
    // required to leave alone, so there would be nothing left to refuse and the exit code would
    // say "refused" for the wrong reason. B applies first, then A publishes the deletion.
    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    assert.equal(await apply({}, quiet, noPackages), ExitCode.Clean);

    useHome(sb.home);
    assert.equal(await push(quiet, { prune: true, confirm: machineId(sb.home) }), ExitCode.Clean);

    useHome(b);
    assert.equal(await apply({ prune: true }, quiet, noPackages), ExitCode.Conflict);
    assert.ok(existsSync(join(skillDir(b, "caveman"), "SKILL.md")), "it removed anyway");
  } finally {
    sb.cleanup();
  }
});

/**
 * The seven defects two reviewers found on `main` AFTER the removal model merged, each with the
 * case nobody had written. 159 green tests, two green bots and a round of mutation checks all
 * passed over three data-loss paths, so every test below is a regression, not a feature.
 * → LOG#^review-block-on-removal
 */

function claudeLink(home: string, name: string): string {
  return join(home, ".claude", "skills", name);
}

/** Replace a store entry with a symlink to an identical dir elsewhere — the shape A really uses. */
function symlinkify(home: string, name: string): void {
  const real = join(home, "elsewhere", name);
  mkdirSync(real, { recursive: true });
  writeFileSync(join(real, "SKILL.md"), readFileSync(join(skillDir(home, name), "SKILL.md")));
  rmSync(skillDir(home, name), { recursive: true, force: true });
  symlinkSync(real, skillDir(home, name));
}

test("C1 — a symlinked skill is never tombstoned: presence is not enumeration", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    await apply({}, quiet, noPackages);

    // `readSkills` filters on isDirectory(), which is lstat-based and answers false for a
    // symlink, so a skill that is still here read as deleted — and `--prune` believed it.
    symlinkify(sb.home, "caveman");

    assert.equal(await push(quiet, { prune: true, confirm: machineId(sb.home) }), ExitCode.Clean);
    assert.deepEqual(publishedLock(sb.remote).deletions, [], "a live skill was tombstoned");
    assert.ok(publishes(sb.remote, "caveman"), "the ref for a live skill was dropped");
    assert.ok(
      remoteFiles(sb.remote).some((f) => f.startsWith("skills/caveman/")),
      "the bytes of a live skill were deleted from the shared repo",
    );
  } finally {
    sb.cleanup();
  }
});

test("C2 — apply --prune leaves a re-created skill alone, valid confirm and all", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    await push(quiet, { prune: true, confirm: machineId(sb.home) });

    // B carries the deletion out, which drops the baseline with the bytes
    useHome(b);
    assert.equal(
      await apply({ prune: true, confirm: machineId(b) }, quiet, noPackages),
      ExitCode.Clean,
    );
    assert.ok(!existsSync(skillDir(b, "caveman")), "prune left the bytes behind");

    // ...and then the name is reused. No baseline = new content, the rule `mergeUnion` applies
    // at push time. Without it `apply --prune` destroyed exactly what `push` would republish.
    writeSkill(b, "caveman", "# authored fresh under a reused name\n");
    assert.equal(
      await apply({ prune: true, confirm: machineId(b) }, quiet, noPackages),
      ExitCode.Clean,
    );
    // Before the read, or the regression is a bare ENOENT from `readFileSync` and the diagnosis
    // below never evaluates — the failure names the mechanism, not just the missing file.
    assert.ok(
      existsSync(join(skillDir(b, "caveman"), "SKILL.md")),
      "apply --prune destroyed content it never installed",
    );
    assert.equal(
      readFileSync(join(skillDir(b, "caveman"), "SKILL.md"), "utf8"),
      "# authored fresh under a reused name\n",
      "apply --prune destroyed content it never installed",
    );
  } finally {
    sb.cleanup();
  }
});

test("C3 — a prune push that spends its retry budget still forgets the baseline", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });

    // the tombstone commits locally, the push never lands
    rejectPushes(sb.remote);
    assert.equal(
      await push(quiet, { prune: true, confirm: machineId(sb.home) }),
      ExitCode.Conflict,
    );
    allowPushes(sb.remote);
    assert.equal(await push(quiet), ExitCode.Clean, "the stranded commit never went out");

    // Deriving the forget-list from this run's `deletions` left the baseline forever: the next
    // run recomputes `gone` as empty, so the name stayed suppressed and could never come back.
    writeSkill(sb.home, "caveman", "# back for real\n");
    assert.equal(await push(quiet), ExitCode.Clean);
    assert.ok(publishes(sb.remote, "caveman"), "the tombstone suppressed the name forever");
    assert.deepEqual(publishedLock(sb.remote).deletions, [], "the tombstone outlived its skill");
  } finally {
    sb.cleanup();
  }
});

test("H1 — a plain push from a machine that still holds a pruned skill restores nothing", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    await push(quiet, { prune: true, confirm: machineId(sb.home) });
    assert.ok(!remoteFiles(sb.remote).some((f) => f.startsWith("skills/caveman/")));

    // B never pruned, so it still holds the bytes. `writeSkillBytes` was unconditional over
    // `shared`, so an ORDINARY push put them back — the ref stayed hidden, so the repo silently
    // re-accumulated files the tombstone merely conceals, including anything pruned BECAUSE it
    // should not be shared. The lock alone cannot witness this.
    useHome(b);
    await apply({}, quiet, noPackages); // additive: B pulls the tombstone and keeps the bytes
    assert.equal(await push(quiet), ExitCode.Clean);
    assert.ok(
      !remoteFiles(sb.remote).some((f) => f.startsWith("skills/caveman/")),
      "a plain push restored the pruned bytes",
    );
    assert.ok(!publishes(sb.remote, "caveman"), "B's push resurrected the ref");
  } finally {
    sb.cleanup();
  }
});

// root ignores mode bits, so the forced EACCES below simply succeeds and the test would fail
// against CORRECT code. CI runs unprivileged; a container or self-hosted runner may not.
const asRoot = process.getuid?.() === 0;

test("H2 — one removal throwing does not strand the baselines of the ones that worked", { skip: asRoot }, async () => {
  const sb = sandbox();
  let locked: string | undefined;
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    // TWO deletions, because the defect is what the FIRST one leaves behind when the second
    // throws: unwrapped, the exception escaped through the mutex before `manifest.write` ran,
    // so the skill that was successfully removed kept a baseline naming bytes that were gone —
    // unrepublishable, and invisible to every command since `readDestination` skips absent names.
    useHome(sb.home);
    await apply({}, quiet, noPackages);
    for (const name of ["caveman", "humanizer"]) {
      rmSync(skillDir(sb.home, name), { recursive: true, force: true });
    }
    await push(quiet, { prune: true, confirm: machineId(sb.home) });

    // A read-only skill dir is EACCES on its own contents — the shape of EPERM/EBUSY/a foreign
    // mount. It must be the one attempted SECOND: the defect is what an earlier, SUCCESSFUL
    // removal leaves behind when a later one escapes, so locking the first skill witnesses
    // nothing (unwrapped, apply simply rejects before removing anything at all).
    useHome(b);
    const r = recorder();
    locked = skillDir(b, "humanizer");
    chmodSync(locked, 0o500);
    let threw = false;
    let code: number | undefined;
    try {
      code = await apply({ prune: true, confirm: machineId(b) }, r.log, noPackages);
    } catch {
      threw = true; // the unwrapped behaviour — the invariant below must hold either way
    }
    chmodSync(locked, 0o700);
    locked = undefined;

    // The order above is load-bearing and comes from `mergeUnion` sorting `deletions` byName.
    // Pinned, because a serialization change would silently turn this test back into a no-op.
    assert.deepEqual(
      r.lines.filter((l) => l.trim().startsWith("- ")).map((l) => l.trim().split(/\s+/)[1]),
      ["caveman", "humanizer"],
      "the failing removal is no longer the second one — this test proves nothing",
    );

    const held = JSON.parse(readFileSync(join(b, ".agentbase", "result-manifest.json"), "utf8")) as {
      lastApplied: Record<string, string>;
      failed: { name: string }[];
    };

    // THE invariant, and it must hold whether apply returned or threw: the removal that landed
    // took its baseline with it. Left behind, that baseline names bytes that are gone — the name
    // can never be republished, and no command can even see it: `readDestination` skips absent
    // names. Recovering meant hand-editing `result-manifest.json`.
    assert.ok(!existsSync(skillDir(b, "caveman")), "the removal that could land did not");
    assert.equal(
      held.lastApplied.caveman,
      undefined,
      "a baseline outlived its bytes — the name can never be republished",
    );
    assert.equal(threw, false, "the removal escaped through the mutex instead of being reported");
    assert.equal(code, ExitCode.Drift, "a failed removal reported as a clean run");

    // the one that threw: bytes AND baseline both kept, and it is reported rather than silent.
    // The `~/.claude` link does NOT survive — `removeSkill` unlinks it before touching the store,
    // deliberately, so the name keeps matching `pending` and a retry still finds it. Until that
    // retry the skill is on disk and invisible to Claude Code, which is the honest cost of
    // making the prune resumable rather than stranding a dangling link outside `pending`.
    assert.ok(
      existsSync(join(skillDir(b, "humanizer"), "SKILL.md")),
      "it destroyed what it could not",
    );
    assert.ok(!existsSync(claudeLink(b, "humanizer")), "the unlink is what makes the retry work");
    assert.ok(held.lastApplied.humanizer !== undefined, "the baseline went while the bytes stayed");
    assert.ok(held.failed.some((f) => f.name === "humanizer"), "a failed removal went unrecorded");

    // and it resumes: the reason the link goes first is that the name still matches `pending`
    assert.equal(
      await apply({ prune: true, confirm: machineId(b) }, quiet, noPackages),
      ExitCode.Clean,
    );
    assert.ok(!existsSync(skillDir(b, "humanizer")), "the retry could not finish the removal");
  } finally {
    if (locked) chmodSync(locked, 0o700);
    sb.cleanup();
  }
});

test("H3 — apply --prune reports a divergent dir it does not own instead of claiming the removal", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    await push(quiet, { prune: true, confirm: machineId(sb.home) });

    // someone replaced our symlink with a real directory of their own
    useHome(b);
    rmSync(claudeLink(b, "caveman"), { recursive: true, force: true });
    mkdirSync(claudeLink(b, "caveman"), { recursive: true });
    writeFileSync(join(claudeLink(b, "caveman"), "SKILL.md"), "# not ours\n");

    const r = recorder();
    // Drift, not Clean: the removal did not happen, so the run has nothing clean to report —
    // which is what stops `doctor` from saying `ok` over a skill that is still live.
    assert.equal(await apply({ prune: true, confirm: machineId(b) }, r.log, noPackages), ExitCode.Drift);
    assert.ok(
      r.lines.some((l) => l.startsWith("! skip") && l.includes("caveman")),
      `a removal it did not make was reported as done: ${r.lines.join(" | ")}`,
    );
    assert.ok(
      existsSync(join(claudeLink(b, "caveman"), "SKILL.md")),
      "apply destroyed a directory it does not own",
    );
    assert.ok(existsSync(skillDir(b, "caveman")), "the store dir went while the live copy stayed");
  } finally {
    sb.cleanup();
  }
});

test("L — status names a pending removal instead of offering to publish it", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    await push(quiet, { prune: true, confirm: machineId(sb.home) });

    // B holds the skill and its baseline, so the tombstone is pending here. A tombstoned name is
    // absent from `lock.skills`, so `diff` called it `added` and status offered to publish a
    // skill the lock says is dead — while reporting the store `clean`.
    useHome(b);
    await apply({}, quiet, noPackages);
    const r = recorder();
    const code = await status({}, r.log);
    assert.ok(
      !r.lines.some((l) => l.includes("^ publish") && l.includes("caveman")),
      `status offered to publish an already-dead skill: ${r.lines.join(" | ")}`,
    );
    assert.ok(
      r.lines.some((l) => l.startsWith("- remove") && l.includes("caveman")),
      `status never mentioned the pending removal: ${r.lines.join(" | ")}`,
    );
    assert.equal(code, ExitCode.Drift, "a pending removal reported as a clean store");
  } finally {
    sb.cleanup();
  }
});

test("C3 — an idle push still forgets: nothing-to-commit is the only exit a quiet machine takes", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    await push(quiet, { prune: true, confirm: machineId(sb.home) });

    // B takes the deletion the ordinary way, then has NOTHING else to send. `forgetBaselines`
    // lived only inside the retry loop, so this exit — `nothing to commit — already in sync`,
    // the one an idle machine always takes — never dropped the baseline. C2 then had a stale
    // baseline to trust, and destroyed content the user had just authored.
    useHome(b);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(b, "caveman"), { recursive: true, force: true });
    const r = recorder();
    assert.equal(await push(r.log), ExitCode.Clean);
    assert.ok(
      r.lines.some((l) => l.includes("nothing to commit")),
      `this test is only meaningful on the idle exit: ${r.lines.join(" | ")}`,
    );

    writeSkill(b, "caveman", "# authored fresh, and it must survive\n");
    assert.equal(
      await apply({ prune: true, confirm: machineId(b) }, quiet, noPackages),
      ExitCode.Clean,
    );
    // Same reason as C2's: without this the regression reads as a missing file, not a stale
    // baseline letting --prune through.
    assert.ok(
      existsSync(join(skillDir(b, "caveman"), "SKILL.md")),
      "a stale baseline let apply --prune destroy freshly authored content",
    );
    assert.equal(
      readFileSync(join(skillDir(b, "caveman"), "SKILL.md"), "utf8"),
      "# authored fresh, and it must survive\n",
      "a stale baseline let apply --prune destroy freshly authored content",
    );
    // and with the baseline gone the tombstone dies, so the name can be shared again
    assert.equal(await push(quiet), ExitCode.Clean);
    assert.ok(publishes(sb.remote, "caveman"), "the retired tombstone still suppressed the name");
  } finally {
    sb.cleanup();
  }
});

test("H3 — a copy where a link belongs is ours to remove, not someone else's to keep", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    await push(quiet, { prune: true, confirm: machineId(sb.home) });

    // `copy`: a real dir whose bytes MATCH the store. `ensureSymlink` replaces one without
    // asking, so it is ours — refusing to remove it buried the name here forever: no ref left
    // to publish, and `apply --prune` skipping it on every later run.
    useHome(b);
    const body = readFileSync(join(skillDir(b, "caveman"), "SKILL.md"));
    rmSync(claudeLink(b, "caveman"), { recursive: true, force: true });
    mkdirSync(claudeLink(b, "caveman"), { recursive: true });
    writeFileSync(join(claudeLink(b, "caveman"), "SKILL.md"), body);

    assert.equal(
      await apply({ prune: true, confirm: machineId(b) }, quiet, noPackages),
      ExitCode.Clean,
    );
    assert.ok(!existsSync(skillDir(b, "caveman")), "the store dir survived a removal it owned");
    assert.ok(!existsSync(claudeLink(b, "caveman")), "the copy survived a removal it owned");
  } finally {
    sb.cleanup();
  }
});

test("C3 — an unreadable store is not a deletion: no baseline is forgotten blind", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    await push(quiet, { prune: true, confirm: machineId(sb.home) });

    // B holds the skill and its baseline, and that baseline is the only thing keeping the
    // tombstone suppressing it. Now B's store goes away — an unmounted volume, `~/.agents` on
    // external media, a move in progress. Every name reads absent, so an unguarded idle push
    // drops every buried baseline at once.
    useHome(b);
    await apply({}, quiet, noPackages);
    const bStore = join(b, ".agents", "skills");
    const stash = join(b, "unmounted");
    renameSync(bStore, stash);
    assert.equal(await push(quiet), ExitCode.Clean);

    // the volume comes back, with the skill still on it
    renameSync(stash, bStore);
    assert.equal(await push(quiet), ExitCode.Clean);
    assert.ok(
      !publishes(sb.remote, "caveman"),
      "a blind forget retired the tombstone and republished a deliberate deletion",
    );
  } finally {
    sb.cleanup();
  }
});

test("C1 — the receiving half too: a symlinked skill is prunable, not silently skipped", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    await push(quiet, { prune: true, confirm: machineId(sb.home) });

    // C1's push half stops a live symlinked skill being tombstoned; this is the other direction.
    // Filtering `pending` through `readSkills` made a symlinked entry invisible, so the deletion
    // could be neither carried out nor reported — the tombstone stayed pending forever on the
    // one machine shaped the way ~/.claude actually is.
    useHome(b);
    await apply({}, quiet, noPackages);
    symlinkify(b, "caveman");

    const r = recorder();
    assert.equal(
      await apply({ prune: true, confirm: machineId(b) }, r.log, noPackages),
      ExitCode.Clean,
    );
    assert.ok(
      r.lines.some((l) => l.trim().startsWith("- caveman")),
      `a pending removal went unreported on a symlinked entry: ${r.lines.join(" | ")}`,
    );
    assert.ok(!existsSync(skillDir(b, "caveman")), "the symlinked entry was never removed");
  } finally {
    sb.cleanup();
  }
});

test("L — --json carries the pending removal, and drops it from what push would publish", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);

    useHome(sb.home);
    await apply({}, quiet, noPackages);
    rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
    await push(quiet, { prune: true, confirm: machineId(sb.home) });

    useHome(b);
    await apply({}, quiet, noPackages);
    const r = recorder();
    assert.equal(await status({ json: true }, r.log), ExitCode.Drift);
    const out = JSON.parse(r.lines.join("\n")) as {
      clean: boolean;
      push: { skills: string[] };
      pending: { deletions: { name: string; by: string }[] };
    };
    assert.equal(out.clean, false, "a pending removal reported as a clean store");
    assert.deepEqual(out.pending.deletions.map((d) => d.name), ["caveman"]);
    assert.ok(!out.push.skills.includes("caveman"), "--json still offered to publish a dead skill");
  } finally {
    sb.cleanup();
  }
});

/*
 * The two guards on `gone` — the line that CREATES tombstones. `forgettable` has carried the
 * store-readable guard since it was written; this line, which publishes deletions to every
 * machine rather than dropping a local baseline, did not. → LOG#^prune-blind-absence
 *
 * Separate tests on purpose: one expression, two guards, and a single test covering both is how
 * H1's write-side filter ended up unwitnessable on this same branch.
 */

test("the store root gone is not a mass deletion — nothing is tombstoned blind", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    // the baselines are what make every name look deliberately deleted once the root goes
    await apply({}, quiet, noPackages);

    // `~/.agents` on external media, unmounted. `~/.agentbase` is a different path and stays,
    // so `manifest.baselines` still names every skill while every one of them reads absent.
    const stash = join(sb.home, "unmounted");
    renameSync(join(sb.home, ".agents", "skills"), stash);

    const r = recorder();
    assert.equal(await push(r.log), ExitCode.Clean);
    assert.equal(
      await push(quiet, { prune: true, confirm: machineId(sb.home) }),
      ExitCode.Clean,
    );

    // The severe claim first, deliberately: the note below is a symptom, this is the damage.
    // Asserted the other way round, a fix that only silenced the note would still look green.
    assert.deepEqual(
      publishedLock(sb.remote).deletions,
      [],
      "an unmounted volume was published as a deletion of every skill on the machine",
    );
    for (const name of A_SKILLS) {
      assert.ok(publishes(sb.remote, name), `the ref for ${name} was dropped over a blind absence`);
      assert.ok(
        remoteFiles(sb.remote).some((f) => f.startsWith(`skills/${name}/`)),
        `${name}'s bytes were deleted from the shared repo over a blind absence`,
      );
    }

    // and the symptom that would have talked a user into running --prune in the first place
    assert.ok(
      !r.lines.some((l) => l.includes("deleted here")),
      `an unreadable store was reported as deletions, recommending --prune: ${r.lines.join(" | ")}`,
    );

    // the volume comes back and nothing has to be re-published to recover
    renameSync(stash, join(sb.home, ".agents", "skills"));
    assert.equal(await push(quiet), ExitCode.Clean);
    assert.deepEqual(publishedLock(sb.remote).deletions, []);
  } finally {
    sb.cleanup();
  }
});

/*
 * `removeSkill`'s skip set — `foreign | divergent | dangling` — is the guard between
 * `apply --prune` and someone else's artifact, and only `divergent` had a test. The one above
 * writes a real dir with different bytes, which `inspectLink` classifies `divergent`, never
 * `foreign`: reducing the skip set to `{divergent}` alone left the whole suite green. So the
 * case the function's own doc comment names — "a symlink into an Obsidian vault" — was the one
 * nobody checked, and it is the shape the real store actually holds.
 */

/** A, then B: B ends up holding a skill A deleted, with the baseline that makes it prunable. */
async function pendingRemovalOnB(sb: ReturnType<typeof sandbox>): Promise<string> {
  seedStore(sb.home);
  await init({ repo: sb.remote }, quiet);
  await push(quiet);

  const b = secondHome(sb);
  await init({ repo: sb.remote }, quiet);
  await apply({}, quiet, noPackages);

  useHome(sb.home);
  await apply({}, quiet, noPackages);
  rmSync(skillDir(sb.home, "caveman"), { recursive: true, force: true });
  await push(quiet, { prune: true, confirm: machineId(sb.home) });

  useHome(b);
  return b;
}

test("H3 — a foreign link is left alone: the Obsidian-vault shape the skip set exists for", async () => {
  const sb = sandbox();
  try {
    const b = await pendingRemovalOnB(sb);

    // the live entry points into a vault, outside both stores — `inspectLink` calls that
    // `foreign`, and destroying it is not this tool's call
    const vault = join(b, "vault", "caveman");
    mkdirSync(vault, { recursive: true });
    writeFileSync(join(vault, "SKILL.md"), "# lives in the vault\n");
    rmSync(claudeLink(b, "caveman"), { recursive: true, force: true });
    symlinkSync(vault, claudeLink(b, "caveman"));

    // Damage first, exit code last: an unmessaged `assert.equal` on the code fires before every
    // diagnostic assertion, so a regression reads as `1 !== 0` and names nothing.
    const r = recorder();
    const code = await apply({ prune: true, confirm: machineId(b) }, r.log, noPackages);
    assert.ok(
      existsSync(join(vault, "SKILL.md")),
      "apply --prune deleted through a foreign link into content it does not own",
    );
    assert.ok(existsSync(skillDir(b, "caveman")), "the store dir went while the live copy stayed");
    assert.ok(
      r.lines.some((l) => l.startsWith("! skip") && l.includes("caveman")),
      `a removal it did not make was reported as done: ${r.lines.join(" | ")}`,
    );
    assert.equal(code, ExitCode.Drift, "a skipped removal was reported as a clean run");
  } finally {
    sb.cleanup();
  }
});

test("H3 — a dangling link is left alone too: an unresolvable target is not permission to delete", async () => {
  const sb = sandbox();
  try {
    const b = await pendingRemovalOnB(sb);

    rmSync(claudeLink(b, "caveman"), { recursive: true, force: true });
    symlinkSync(join(b, "never-mounted", "caveman"), claudeLink(b, "caveman"));

    const r = recorder();
    const code = await apply({ prune: true, confirm: machineId(b) }, r.log, noPackages);
    assert.ok(
      existsSync(skillDir(b, "caveman")),
      "the store dir went on the word of a link that resolves to nothing",
    );
    assert.ok(
      r.lines.some((l) => l.startsWith("! skip") && l.includes("caveman")),
      `a removal it did not make was reported as done: ${r.lines.join(" | ")}`,
    );
    assert.equal(code, ExitCode.Drift, "a skipped removal was reported as a clean run");
  } finally {
    sb.cleanup();
  }
});

test("H3 — a stale link IS ours: apply's own writer replaces it, so --prune removes it", async () => {
  const sb = sandbox();
  try {
    const b = await pendingRemovalOnB(sb);

    // points inside a store we manage, just at the wrong entry — `ensureSymlink` overwrites
    // this one, so refusing to remove it would bury the name on this machine forever
    rmSync(claudeLink(b, "caveman"), { recursive: true, force: true });
    symlinkSync(skillDir(b, "humanizer"), claudeLink(b, "caveman"));

    const r = recorder();
    const code = await apply({ prune: true, confirm: machineId(b) }, r.log, noPackages);
    assert.ok(!existsSync(skillDir(b, "caveman")), "a stale link buried the name instead");
    assert.ok(
      existsSync(join(skillDir(b, "humanizer"), "SKILL.md")),
      "removing the link deleted what it pointed at",
    );
    assert.ok(
      !r.lines.some((l) => l.startsWith("! skip")),
      `a link apply itself would replace was refused: ${r.lines.join(" | ")}`,
    );
    assert.equal(code, ExitCode.Clean, "a removal it did make was reported as drift");
  } finally {
    sb.cleanup();
  }
});

test("a dangling symlink is an unreadable skill, not a deleted one", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    await apply({}, quiet, noPackages);

    // caveman lives in an Obsidian vault that is not mounted right now: the store root is
    // perfectly readable, so `storeReadable` says yes and only this one name reads absent.
    symlinkify(sb.home, "caveman");
    rmSync(join(sb.home, "elsewhere", "caveman"), { recursive: true, force: true });
    assert.ok(!existsSync(skillDir(sb.home, "caveman")), "the link still resolves — no dangle");

    // ...and in the same run, one skill really is deleted. Without it this test would pass for
    // the trivial reason that the run pruned nothing at all.
    rmSync(skillDir(sb.home, "humanizer"), { recursive: true, force: true });

    assert.equal(
      await push(quiet, { prune: true, confirm: machineId(sb.home) }),
      ExitCode.Clean,
    );
    assert.deepEqual(
      publishedLock(sb.remote).deletions.map((d) => d.name),
      ["humanizer"],
      "an unreachable symlink target was published as a deletion",
    );
    assert.ok(publishes(sb.remote, "caveman"), "the ref for an unreadable skill was dropped");
    assert.ok(
      remoteFiles(sb.remote).some((f) => f.startsWith("skills/caveman/")),
      "the bytes of an unreadable skill were deleted from the shared repo",
    );
  } finally {
    sb.cleanup();
  }
});
