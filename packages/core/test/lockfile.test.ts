import { test } from "node:test";
import assert from "node:assert/strict";
import { build, parse, serialize, diff } from "../src/lockfile.js";
import type { StoreState } from "../src/index.js";

// Real-store subset: a github marketplace, a git-url marketplace, a SHA-only-pin plugin,
// a sourced skill, and one untracked (authored) skill.
const state: StoreState = {
  marketplaces: [
    { name: "everything-claude-code", sourceKind: "github", repo: "affaan-m/everything-claude-code", installLocation: "/Users/x/.claude/plugins/marketplaces/ecc" },
    { name: "claude-plugins-official", sourceKind: "git", url: "https://github.com/anthropics/claude-plugins-official.git", installLocation: "/abs/off" },
  ],
  plugins: [
    { name: "context7", marketplace: "claude-plugins-official", scope: "user", version: "unknown", gitCommitSha: "27d2b86", installPath: "/abs/context7/unknown" },
    { name: "everything-claude-code", marketplace: "everything-claude-code", scope: "user", version: "1.2.0", gitCommitSha: "d85b1ae", installPath: "/abs/ecc/1.2.0" },
  ],
  skills: [
    { name: "caveman", dir: "/x/.agents/skills/caveman", lockEntry: { source: "mattpocock/skills", sourceType: "github", sourceUrl: "https://github.com/mattpocock/skills.git", skillPath: "skills/productivity/caveman/SKILL.md", skillFolderHash: "17972a" } },
    { name: "adam-vault", dir: "/x/.agents/skills/adam-vault" },
  ],
};

test("build resolves applyClass/fetchUrl and strips machine paths", () => {
  const lock = build(state, { now: "2026-07-23T00:00:00.000Z" });
  assert.equal(lock.schemaVersion, 1);

  const ecc = lock.marketplaces.find((m) => m.name === "everything-claude-code")!;
  assert.equal(ecc.applyClass, "git-checkout");
  assert.equal(ecc.fetchUrl, "https://github.com/affaan-m/everything-claude-code.git");

  const off = lock.marketplaces.find((m) => m.name === "claude-plugins-official")!;
  assert.equal(off.applyClass, "reclone-url@sha");
  assert.equal(off.fetchUrl, "https://github.com/anthropics/claude-plugins-official.git");

  // plugins: uniformly reclone-url@sha; fetchUrl inherited from the marketplace
  const c7 = lock.plugins.find((p) => p.name === "context7")!;
  assert.equal(c7.applyClass, "reclone-url@sha");
  assert.equal(c7.fetchUrl, off.fetchUrl);
  assert.equal(c7.version, "unknown");

  // no machine-absolute paths leak into the manifest
  const blob = JSON.stringify(lock);
  assert.ok(!blob.includes("/abs/"));
  assert.ok(!blob.includes("installPath"));
});

test("skill originClass + fork hash rules", () => {
  const lock = build(state, { now: "t" });
  const cave = lock.skills.find((s) => s.name === "caveman")!;
  assert.equal(cave.originClass, "sourced");
  assert.equal(cave.sourceUrl, "https://github.com/mattpocock/skills.git");
  // MUST NOT copy the installer's hash into the fork-comparison field
  assert.equal(cave.skillFolderHash, undefined);

  const av = lock.skills.find((s) => s.name === "adam-vault")!;
  assert.equal(av.originClass, "authored");

  // deterministic sort
  assert.deepEqual(lock.skills.map((s) => s.name), ["adam-vault", "caveman"]);
});

test("serialize → parse round-trips", () => {
  const lock = build(state, { now: "2026-07-23T00:00:00.000Z" });
  assert.deepEqual(parse(serialize(lock)), lock);
});

test("parse rejects an unsupported schemaVersion", () => {
  assert.throws(() => parse(JSON.stringify({ schemaVersion: 2, marketplaces: [], plugins: [], skills: [] })));
});

test("diff: added/removed skills + plugin sha change", () => {
  const a = build(state, { now: "t" });
  const state2 = structuredClone(state);
  state2.skills = state2.skills.filter((s) => s.name !== "adam-vault");
  state2.plugins.find((p) => p.name === "context7")!.gitCommitSha = "9999999";
  const b = build(state2, { now: "t" });

  const d = diff(a, b);
  assert.deepEqual(d.skills.removed.map((s) => s.name), ["adam-vault"]);
  assert.equal(d.skills.added.length, 0);
  assert.equal(d.plugins.changed.length, 1);
  assert.equal(d.plugins.changed[0]!.name, "context7");
});
