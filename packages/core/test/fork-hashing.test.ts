import { test } from "node:test";
import assert from "node:assert/strict";
import { hashFolder, classify, isVolatile, HASH_ALGO_VERSION } from "../src/fork-hashing.js";
import type { SkillRef } from "../src/types.js";

const FILES = [
  { path: "SKILL.md", content: Buffer.from("# handoff\n") },
  { path: "references/project-structure.md", content: Buffer.from("rule 0\n") },
];

/**
 * The pinned fingerprint of FILES under algo v1. Changing normalization MUST break this —
 * a silently shifting hash restates every recorded baseline as drift.
 */
const GOLDEN = "v1:e330d02ead3c79acf2663164fc9487c31ac4114f274d205a95d936169e8ef9f6";

test("hashFolder is golden + algo-tagged", () => {
  assert.equal(hashFolder(FILES), GOLDEN);
  assert.ok(hashFolder(FILES).startsWith(`${HASH_ALGO_VERSION}:`));
});

test("hashFolder normalizes: input order, CRLF, volatile files", () => {
  assert.equal(hashFolder([...FILES].reverse()), GOLDEN);
  const crlf = FILES.map((f) => ({
    path: f.path,
    content: Buffer.from(f.content.toString("utf8").replace(/\n/g, "\r\n")),
  }));
  assert.equal(hashFolder(crlf), GOLDEN);
  assert.equal(hashFolder([...FILES, { path: ".DS_Store", content: Buffer.from("junk") }]), GOLDEN);
  assert.equal(hashFolder([...FILES, { path: ".git/HEAD", content: Buffer.from("ref: x") }]), GOLDEN);
});

test("hashFolder still sees real content changes", () => {
  const edited = [{ ...FILES[0]!, content: Buffer.from("# handoff (edited)\n") }, FILES[1]!];
  assert.notEqual(hashFolder(edited), GOLDEN);
  // a rename is a change too — paths are part of the manifest
  const renamed = [{ path: "SKILL.markdown", content: FILES[0]!.content }, FILES[1]!];
  assert.notEqual(hashFolder(renamed), GOLDEN);
});

test("isVolatile covers OS droppings and nested VCS state at any depth", () => {
  assert.ok(isVolatile(".DS_Store"));
  assert.ok(isVolatile("references/.DS_Store"));
  assert.ok(isVolatile("Thumbs.db"));
  assert.ok(isVolatile(".git/HEAD"));
  assert.ok(isVolatile("vendor/.git/config"));
  assert.ok(!isVolatile("SKILL.md"));
  assert.ok(!isVolatile("references/git-notes.md"));
});

const sourced = (hash?: string): SkillRef => ({
  name: "handoff",
  originClass: "sourced",
  sourceUrl: "https://github.com/mattpocock/skills.git",
  skillPath: "skills/productivity/handoff/SKILL.md",
  skillFolderHash: hash,
});

test("classify: origin short-circuits before any hash comparison", () => {
  const owned: SkillRef = { name: "adam-vault", originClass: "authored" };
  assert.equal(classify({ ref: owned, diskHash: "v1:whatever" }), "authored");
  const local: SkillRef = { name: "local-plugin-skill", originClass: "no-source" };
  assert.equal(classify({ ref: local, diskHash: "v1:whatever" }), "no-source");
});

test("classify: with a baseline, drift from what WE wrote is forked", () => {
  const ref = sourced("v1:repo");
  assert.equal(classify({ ref, diskHash: "v1:mine", lastAppliedHash: "v1:mine" }), "pristine");
  assert.equal(classify({ ref, diskHash: "v1:edited", lastAppliedHash: "v1:mine" }), "forked");
  // the repo moving ahead does not make the machine forked — only the local baseline decides
  assert.equal(classify({ ref: sourced("v1:newer"), diskHash: "v1:mine", lastAppliedHash: "v1:mine" }), "pristine");
});

test("classify: without a baseline, divergence is a collision, not a fork", () => {
  // device B, agentbase never applied here, bytes already match the repo → nothing to do
  assert.equal(classify({ ref: sourced("v1:repo"), diskHash: "v1:repo" }), "pristine");
  // device B holding different bytes: a hand-edit and a stale install are indistinguishable
  assert.equal(classify({ ref: sourced("v1:repo"), diskHash: "v1:other" }), "collision");
  // fail-closed when the repo hash was never recorded
  assert.equal(classify({ ref: sourced(undefined), diskHash: "v1:other" }), "collision");
});

test("classify: forked and collision never collapse into each other", () => {
  const diskHash = "v1:other";
  const ref = sourced("v1:repo");
  assert.equal(classify({ ref, diskHash, lastAppliedHash: "v1:repo" }), "forked");
  assert.equal(classify({ ref, diskHash }), "collision");
});
