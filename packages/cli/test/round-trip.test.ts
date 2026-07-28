// The whole loop, both directions: A publishes, B joins and publishes back, A picks up what B
// added without losing its own. Every other two-machine test switches to B and ends there,
// so the return leg — the one `mergeUnion` exists for — was asserted nowhere.
// → wiki/dev-setup.md, "the union push proving itself"
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ExitCode } from "@agentbase/core";
import { init } from "../src/commands/init.js";
import { push } from "../src/commands/push.js";
import { apply } from "../src/commands/apply.js";
import {
  sandbox,
  seedStore,
  secondHome,
  useHome,
  remoteFile,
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
