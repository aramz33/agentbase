import { test } from "node:test";
import assert from "node:assert/strict";
import { computePlan, render, writes, type DestinationSkill } from "../src/apply-plan.js";
import type { SkillRef } from "../src/types.js";

const REPO_HASH = "v1:aaaa";
const ref = (name: string, over: Partial<SkillRef> = {}): SkillRef => ({
  name,
  originClass: "sourced",
  skillFolderHash: REPO_HASH,
  ...over,
});

const plan = (
  refs: SkillRef[],
  dest: Record<string, DestinationSkill>,
  repoSkills = refs.map((r) => r.name),
) =>
  computePlan({
    refs,
    dest: new Map(Object.entries(dest)),
    repoSkills: new Set(repoSkills),
  });

test("absent on this machine is an install", () => {
  assert.deepEqual(plan([ref("caveman")], {}), [
    { kind: "install", name: "caveman", reason: "missing" },
  ]);
});

test("THE INVARIANT: bytes already equal to the repo produce no op at all", () => {
  // push -> apply on the same machine must be a no-op. Every skill is pristine-and-equal, so
  // an empty plan is the only correct answer. A non-empty one here is a defect.
  const refs = [ref("a"), ref("b"), ref("c")];
  const dest = Object.fromEntries(refs.map((r) => [r.name, { diskHash: REPO_HASH }]));
  assert.deepEqual(plan(refs, dest), []);
});

test("a baseline that matches disk while the repo moved is a relink", () => {
  const ops = plan([ref("caveman")], {
    caveman: { diskHash: "v1:old", lastAppliedHash: "v1:old" },
  });
  assert.deepEqual(ops, [{ kind: "relink", name: "caveman", reason: "bytes changed" }]);
});

test("disk drifting from what we wrote is forked — skipped, never overwritten", () => {
  const ops = plan([ref("handoff")], {
    handoff: { diskHash: "v1:handedited", lastAppliedHash: "v1:weWrote" },
  });
  assert.equal(ops[0]?.kind, "skip");
  assert.match(ops[0]?.reason ?? "", /forked/);
  assert.deepEqual(writes(ops), []);
});

test("no baseline and different bytes is a collision — skipped, not guessed at", () => {
  const ops = plan([ref("handoff")], { handoff: { diskHash: "v1:different" } });
  assert.equal(ops[0]?.kind, "skip");
  assert.match(ops[0]?.reason ?? "", /collision/);
});

test("a ref the repo has no bytes for cannot be installed", () => {
  const ops = plan([ref("ghost")], {}, []);
  assert.deepEqual(ops, [{ kind: "skip", name: "ghost", reason: "no bytes in repo" }]);
});

test("a write that would erase a nested git repo is skipped instead", () => {
  const ops = plan([ref("humanizer")], {
    humanizer: { diskHash: "v1:old", lastAppliedHash: "v1:old", hasNestedGit: true },
  });
  assert.equal(ops[0]?.kind, "skip");
  assert.match(ops[0]?.reason ?? "", /nested git/);
});

test("nested git does not block a skill that needs no write", () => {
  const ops = plan([ref("humanizer")], { humanizer: { diskHash: REPO_HASH, hasNestedGit: true } });
  assert.deepEqual(ops, []);
});

test("authored skills are planned exactly like sourced ones", () => {
  // 37 of the 220 real lock skills are `authored`. An origin-based short-circuit here would
  // both leave them uninstalled on a fresh machine and strip their fork protection —
  // wiki/fork-hashing.md scopes v1's guard as "the 38 authored/forked incl. adam-vault".
  const authored = ref("adam-vault", { originClass: "authored" });
  assert.deepEqual(plan([authored], {}), [
    { kind: "install", name: "adam-vault", reason: "missing" },
  ]);
  const forked = plan([authored], {
    "adam-vault": { diskHash: "v1:mine", lastAppliedHash: "v1:weWrote" },
  });
  assert.equal(forked[0]?.kind, "skip");
  assert.match(forked[0]?.reason ?? "", /forked/);
});

test("additive: a skill the lock does not mention is left alone", () => {
  const ops = plan([ref("a")], { a: { diskHash: REPO_HASH }, "local-only": { diskHash: "v1:x" } });
  assert.deepEqual(ops, []);
});

test("render uses the frozen plan format", () => {
  const out = render([
    { kind: "install", name: "caveman", reason: "missing" },
    { kind: "skip", name: "handoff", reason: "forked — guarded" },
  ]);
  assert.equal(
    out,
    "+ install caveman  (missing)\n" + //
      "! skip    handoff  (forked — guarded)",
  );
});
