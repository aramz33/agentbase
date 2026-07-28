import { test } from "node:test";
import assert from "node:assert/strict";
import { build, parse, serialize, diff, sameContent, mergeUnion } from "../src/lockfile.js";
import { readFileSync } from "node:fs";
import type { StoreState, Lock } from "../src/index.js";

type SchemaProps = { properties: Record<string, unknown> };
type SchemaShape = SchemaProps & { $defs: Record<"skill" | "plugin" | "marketplace", SchemaProps> };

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

// --- mtime (P1) + union (P2) ---

test("modifiedAt travels into the lock but never triggers a rewrite on its own", () => {
  const withTimes: StoreState = {
    ...state,
    skills: state.skills.map((s) => ({ ...s, modifiedAt: "2026-07-27T10:00:00.000Z" })),
  };
  const a = build(withTimes, { now: "t" });
  assert.equal(a.skills[0]!.modifiedAt, "2026-07-27T10:00:00.000Z");

  // a touched-but-unchanged skill must not produce a commit per session
  const touched = build(
    { ...state, skills: state.skills.map((s) => ({ ...s, modifiedAt: "2026-07-27T18:00:00.000Z" })) },
    { now: "t" },
  );
  assert.ok(sameContent(a, touched));

  // but a real byte change still rewrites, carrying the fresh mtime with it
  const edited = build(withTimes, { now: "t", hashOf: () => "v1:deadbeef" });
  assert.ok(!sameContent(a, edited));

  // migration: a lock predating timestamps must NOT compare equal to one that has them, or
  // the single push that introduces them decides nothing changed and never writes them.
  const before = build(state, { now: "t" });
  assert.ok(!sameContent(before, a));
});

test("mergeUnion keeps the other machine's skills and plugins, local wins on overlap", () => {
  const mine = build(state, { now: "t" });
  const theirs: Lock = {
    ...mine,
    skills: [
      { name: "adam-vault", originClass: "authored", skillFolderHash: "v1:theirs" },
      { name: "home-only", originClass: "authored", skillFolderHash: "v1:home" },
      { name: "bytes-gone", originClass: "authored" },
    ],
    plugins: [
      { ...mine.plugins[0]!, gitCommitSha: "OLDSHA" },
      { ...mine.plugins[0]!, name: "home-plugin", gitCommitSha: "homesha" },
    ],
    marketplaces: [{ name: "home-mkt", applyClass: "git-checkout", fetchUrl: "https://x/y.git" }],
  };

  // the repo carries bytes for home-only but not for bytes-gone
  const merged = mergeUnion(mine, theirs, new Set(["adam-vault", "caveman", "home-only"]));

  assert.deepEqual(merged.skills.map((s) => s.name), ["adam-vault", "caveman", "home-only"]);
  // local wins: adam-vault keeps MY entry, not theirs
  assert.equal(merged.skills.find((s) => s.name === "adam-vault")!.skillFolderHash, undefined);
  // a ref whose bytes are absent is dropped — apply could only skip it
  assert.ok(!merged.skills.some((s) => s.name === "bytes-gone"));

  // plugins union by name@marketplace, local sha wins so the lock cannot oscillate
  assert.equal(merged.plugins.find((p) => p.name === "context7")!.gitCommitSha, "27d2b86");
  assert.ok(merged.plugins.some((p) => p.name === "home-plugin"));
  assert.ok(merged.marketplaces.some((m) => m.name === "home-mkt"));
});

test("mergeUnion with no previous lock is the identity", () => {
  const mine = build(state, { now: "t" });
  assert.deepEqual(mergeUnion(mine, undefined, new Set()), mine);
});

test("docs/lock.schema.json declares exactly the keys a built lock carries", () => {
  // The schema is `additionalProperties: false` and nothing validates against it, so it rotted
  // silently: `modifiedAt` landed in every lock and the schema went on rejecting all of them.
  // Key sets, not a validator — that is the whole check, and it costs no dependency.
  const schema = JSON.parse(
    readFileSync(new URL("../../../docs/lock.schema.json", import.meta.url), "utf8"),
  ) as SchemaShape;

  // one fixture carrying every optional field, so set equality is the honest assertion
  const lock = build(
    { ...state, skills: state.skills.map((s) => ({ ...s, modifiedAt: "2026-07-27T12:00:00.000Z" })) },
    { now: "2026-07-23T00:00:00.000Z", hashOf: () => "v1:abc" },
  );

  const declared = (o: { properties: Record<string, unknown> }) => Object.keys(o.properties).sort();
  const emitted = (items: object[]) => [...new Set(items.flatMap((i) => Object.keys(i)))].sort();

  assert.deepEqual(declared(schema), Object.keys(lock).sort());
  assert.deepEqual(declared(schema.$defs.skill), emitted(lock.skills));
  assert.deepEqual(declared(schema.$defs.plugin), emitted(lock.plugins));
  assert.deepEqual(declared(schema.$defs.marketplace), emitted(lock.marketplaces));
});
