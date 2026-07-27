import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { ExitCode } from "@agentbase/core";
import { registerCommands } from "../src/commands/index.js";
import { init } from "../src/commands/init.js";
import { push } from "../src/commands/push.js";
import { apply } from "../src/commands/apply.js";
import { status } from "../src/commands/status.js";
import { sandbox, seedStore, secondHome, quiet, noPackages } from "./helpers.js";

/** Collects the command's stdout so the rendered report can be asserted on. */
function recorder(): { lines: string[]; log: (s: string) => void; text: string } {
  const lines: string[] = [];
  return {
    lines,
    log: (s: string) => lines.push(s),
    get text() {
      return lines.join("\n");
    },
  };
}

/** Device A: seed, init, push. Then switch to a fresh device B on the same remote. */
async function pushedFromA(sb: ReturnType<typeof sandbox>): Promise<string> {
  seedStore(sb.home);
  await init({ repo: sb.remote }, quiet);
  await push(quiet);
  const b = secondHome(sb);
  await init({ repo: sb.remote }, quiet);
  return b;
}

test("the machine that just pushed is clean on every axis", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    const r = recorder();
    assert.equal(await status({}, r.log), ExitCode.Clean);
    assert.match(r.text, /apply\s+nothing to do/);
    assert.match(r.text, /push\s+nothing to publish/);
    assert.match(r.text, /in sync with origin/);
  } finally {
    sb.cleanup();
  }
});

test("store skills with no ~/.claude/skills entry are never counted as drift", async () => {
  // The regression this file exists for. On the real machine 32 store skills carry no link
  // entry; a link-state drift check would report a permanent, unfixable 32. Drift is keyed on
  // bytes only — `doctor` owns the link layer. → apply-plan.ts, LOG 2026-07-27
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    // precondition: the store is populated and the link layer is entirely absent
    assert.ok(existsSync(join(sb.home, ".agents", "skills", "caveman")));
    assert.equal(existsSync(join(sb.home, ".claude", "skills")), false);

    const r = recorder();
    assert.equal(await status({}, r.log), ExitCode.Clean);
    assert.match(r.text, /apply\s+nothing to do/);

    // and linking exactly one of them changes nothing either — status never reads the layer
    const links = join(sb.home, ".claude", "skills");
    mkdirSync(links, { recursive: true });
    symlinkSync(join(sb.home, ".agents", "skills", "caveman"), join(links, "caveman"));

    const after = recorder();
    assert.equal(await status({}, after.log), ExitCode.Clean);
    assert.equal(after.text.replace(/^repo.*$/m, ""), r.text.replace(/^repo.*$/m, ""));
  } finally {
    sb.cleanup();
  }
});

test("a fresh device reports the whole store as drift and exits 1", async () => {
  const sb = sandbox();
  try {
    await pushedFromA(sb);

    const r = recorder();
    assert.equal(await status({}, r.log), ExitCode.Drift);
    assert.match(r.text, /apply\s+3 install/);
    assert.ok(r.lines.some((l) => l.includes("+ install") && l.includes("caveman")), r.text);
    // the package reconciler's side of the same plan
    assert.ok(r.lines.some((l) => l.includes("+ plugin") && l.includes("context7@official")), r.text);
  } finally {
    sb.cleanup();
  }
});

test("a hand-edit lands on the fork axis, not silently in the drift count", async () => {
  const sb = sandbox();
  try {
    const b = await pushedFromA(sb);
    await apply({}, quiet, noPackages);
    writeFileSync(join(b, ".agents", "skills", "caveman", "SKILL.md"), "# edited by hand\n");

    const r = recorder();
    assert.equal(await status({}, r.log), ExitCode.Drift);
    assert.match(r.text, /fork\s+.*1 forked/);
    assert.ok(r.lines.some((l) => l.includes("! skip") && l.includes("caveman")), r.text);
  } finally {
    sb.cleanup();
  }
});

test("a skill only this machine has shows up as publishable, not as missing", async () => {
  const sb = sandbox();
  try {
    const b = await pushedFromA(sb);
    await apply({}, quiet, noPackages);
    mkdirSync(join(b, ".agents", "skills", "brand-new"), { recursive: true });
    writeFileSync(join(b, ".agents", "skills", "brand-new", "SKILL.md"), "# new here\n");

    const r = recorder();
    assert.equal(await status({}, r.log), ExitCode.Drift);
    assert.match(r.text, /push\s+1 new \(1 skill/);
    assert.ok(r.lines.some((l) => l.includes("^ publish") && l.includes("brand-new")), r.text);
  } finally {
    sb.cleanup();
  }
});

test("--json carries the same verdict as the rendered report", async () => {
  const sb = sandbox();
  try {
    await pushedFromA(sb);
    const r = recorder();

    assert.equal(await status({ json: true }, r.log), ExitCode.Drift);
    const out = JSON.parse(r.text) as {
      clean: boolean;
      repo: { branch: string; ahead: number | null };
      apply: { skills: Array<{ kind: string; name: string }> };
      fork: Record<string, string[]>;
      pending: { failed: unknown[] };
    };

    assert.equal(out.clean, false);
    assert.equal(out.repo.branch, "main");
    assert.equal(out.repo.ahead, 0);
    assert.deepEqual(
      out.apply.skills.map((s) => `${s.kind} ${s.name}`).sort(),
      ["install caveman", "install humanizer", "install research-lookup"],
    );
    // nothing is installed here yet, so no skill can be classified on the fork axis
    assert.deepEqual(Object.values(out.fork).flat(), []);
    assert.deepEqual(out.pending.failed, []);
  } finally {
    sb.cleanup();
  }
});

test("--json survives the commander wiring, in either position", async () => {
  // It did not, once: `--json` was declared a second time on the subcommand, and commander
  // resolves a flag against the parent first — so the copy never fired and `status --json`
  // silently printed the human report. Asserting the flag object is not enough; only running
  // the registered action proves which one the command reads.
  const sb = sandbox();
  const real = console.log;
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    for (const argv of [["status", "--json"], ["--json", "status"]]) {
      const r = recorder();
      console.log = r.log;
      const program = new Command();
      registerCommands(program);
      await program.parseAsync(["node", "agentbase", ...argv]);
      console.log = real;
      assert.doesNotThrow(() => JSON.parse(r.text), `${argv.join(" ")} did not print JSON`);
    }
  } finally {
    console.log = real;
    sb.cleanup();
  }
});

test("status refuses to guess before init", async () => {
  const sb = sandbox();
  try {
    assert.equal(await status({}, quiet), ExitCode.Error);
  } finally {
    sb.cleanup();
  }
});

test("status never takes the mutex — a concurrent run must not block a read", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);

    // a live holder: our own pid, which `mutex.acquire` would refuse to steal
    writeFileSync(join(sb.home, ".agentbase", "lock"), String(process.pid));
    assert.equal(await status({}, quiet), ExitCode.Clean);
  } finally {
    sb.cleanup();
  }
});
