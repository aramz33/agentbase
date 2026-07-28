import { test } from "node:test";
import assert from "node:assert/strict";
import { computeSyncPlan } from "../src/sync-plan.js";
import type { Op, SkillRef, SkillOnDisk } from "../src/index.js";

/** most cases have no tombstones; the ones that do say so at the call site */
const NONE: ReadonlySet<string> = new Set();

const T1 = "2026-07-27T10:00:00.000Z";
const T2 = "2026-07-27T12:00:00.000Z";

const ref = (name: string, modifiedAt?: string): SkillRef => ({
  name,
  originClass: "authored",
  skillFolderHash: `v1:${name}`,
  modifiedAt,
});
const disk = (name: string, modifiedAt?: string, tracked = false): SkillOnDisk => ({
  name,
  dir: `/x/${name}`,
  modifiedAt,
  ...(tracked
    ? {
        lockEntry: {
          source: "s", sourceType: "github", sourceUrl: "u", skillPath: "p", skillFolderHash: "h",
        },
      }
    : {}),
});
const shared = () => "shared" as const;

test("only resolvable skips become conflicts, and newest picks the side", () => {
  const ops: Op[] = [
    { kind: "install", name: "fresh", reason: "missing" },
    { kind: "relink", name: "moved", reason: "bytes changed" },
    { kind: "skip", name: "mine-newer", reason: "collision", conflict: true },
    { kind: "skip", name: "theirs-newer", reason: "forked — guarded", conflict: true },
    // not resolvable by picking a side — nothing to choose between / taking theirs destroys it
    { kind: "skip", name: "no-bytes", reason: "no bytes in repo" },
    { kind: "skip", name: "nested", reason: "nested git repo — would be erased" },
  ];

  const plan = computeSyncPlan({
    ops,
    refs: [ref("mine-newer", T1), ref("theirs-newer", T2)],
    local: [disk("mine-newer", T2), disk("theirs-newer", T1)],
    bucketOf: shared,
    deleted: NONE,
  });

  assert.deepEqual(plan.conflicts.map((c) => c.name), ["mine-newer", "theirs-newer"]);
  assert.equal(plan.conflicts[0]!.newer, "mine");
  assert.equal(plan.conflicts[1]!.newer, "theirs");
  assert.equal(plan.conflicts[0]!.reason, "collision");
});

test("a missing or equal timestamp yields no default rather than a guess", () => {
  const ops: Op[] = [
    { kind: "skip", name: "no-store-time", reason: "collision", conflict: true },
    { kind: "skip", name: "no-local-time", reason: "collision", conflict: true },
    { kind: "skip", name: "same-time", reason: "collision", conflict: true },
  ];
  const plan = computeSyncPlan({
    ops,
    refs: [ref("no-store-time"), ref("no-local-time", T1), ref("same-time", T1)],
    local: [disk("no-store-time", T1), disk("no-local-time"), disk("same-time", T1)],
    bucketOf: shared,
    deleted: NONE,
  });
  assert.deepEqual(plan.conflicts.map((c) => c.newer), [undefined, undefined, undefined]);
});

test("publish is local-only, shared-bucket, and carries provenance", () => {
  const plan = computeSyncPlan({
    ops: [],
    refs: [ref("in-store", T1)],
    local: [
      disk("in-store", T1),
      disk("home-only", T1, true),
      disk("mystery", T1),
      disk("learned", T1),
    ],
    bucketOf: (n) => (n === "learned" ? "per-machine" : "shared"),
    deleted: NONE,
  });

  assert.deepEqual(plan.publish, [
    { name: "home-only", tracked: true },
    { name: "mystery", tracked: false },
  ]);
});

/**
 * A tombstoned skill is absent from the lock's refs, so it looks exactly like a local-only one.
 * Offering it would let `sync` hand back what `prune` removed, through the one command whose
 * vocabulary never mentions deletion. → LOG#^removal-tombstones
 */
test("a tombstoned skill is never offered for publishing", () => {
  const plan = computeSyncPlan({
    ops: [],
    refs: [],
    local: [disk("home-only", T1, true), disk("buried", T1, true)],
    bucketOf: shared,
    deleted: new Set(["buried"]),
  });

  assert.deepEqual(plan.publish, [{ name: "home-only", tracked: true }]);
});
