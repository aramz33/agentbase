// The whole loop, both directions: A publishes, B joins and publishes back, A picks up what B
// added without losing its own. Every other two-machine test switches to B and ends there,
// so the return leg — the one `mergeUnion` exists for — was asserted nowhere.
// → wiki/dev-setup.md, "the union push proving itself"
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExitCode } from "@agentbase/core";
import { init } from "../src/commands/init.js";
import { sync } from "../src/commands/sync.js";
import { push } from "../src/commands/push.js";
import { apply } from "../src/commands/apply.js";
import {
  sandbox,
  seedStore,
  secondHome,
  useHome,
  remoteFile,
  remoteFiles,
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

    // and the receiving half, on a machine that has a pending tombstone
    assert.equal(await push(quiet, { prune: true, confirm: machineId(sb.home) }), ExitCode.Clean);
    writeSkill(sb.home, "caveman", "# back by hand, so there is something to refuse to remove\n");
    assert.equal(await apply({ prune: true }, quiet, noPackages), ExitCode.Conflict);
    assert.ok(existsSync(join(skillDir(sb.home, "caveman"), "SKILL.md")), "it removed anyway");
  } finally {
    sb.cleanup();
  }
});
