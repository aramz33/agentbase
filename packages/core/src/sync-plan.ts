// Pure planner for `sync` (no FS). Composes on top of apply-plan rather than reclassifying:
// apply already decides who may write what, and everything it can settle on its own — install,
// relink, identical bytes — must NOT reach the picker. What is left is the genuinely
// two-sided material. → wiki/apply-engine.md
import type { Op } from "./apply-plan.js";
import type { SkillRef, SkillOnDisk } from "./types.js";
import type { Bucket } from "./overlay.js";

/** Which side the newest-wins default points at. */
export type Side = "mine" | "theirs";

export interface Conflict {
  name: string;
  /** why apply refused to write it — carried through so the picker can say so. */
  reason: string;
  /** the newest-wins default, or undefined when neither side has a usable timestamp. */
  newer?: Side;
  mineAt?: string;
  theirsAt?: string;
}

export interface Publishable {
  name: string;
  /** has a `.skill-lock.json` entry — i.e. a known upstream, not an unexplained local dir. */
  tracked: boolean;
}

export interface SyncPlan {
  conflicts: Conflict[];
  publish: Publishable[];
}

export interface SyncPlanInput {
  /** the file reconciler's verdict for this machine. */
  ops: readonly Op[];
  /** the lock's refs, for timestamps. */
  refs: readonly SkillRef[];
  /** every skill dir on this machine. */
  local: readonly SkillOnDisk[];
  /** `learned/` and friends never travel → store.classifySkillDir. */
  bucketOf: (name: string) => Bucket;
  /**
   * Names the lock records as deleted. A tombstoned skill is absent from `refs`, so without
   * this it reads as "exists only here" and `sync` offers to publish it — answering yes would
   * undo a deletion through the one command that never mentions the word.
   */
  deleted: ReadonlySet<string>;
}

/**
 * Two groups, and nothing else:
 *
 * - **conflicts** — bytes differ on both sides and apply refused to choose. Default is the
 *   more recently modified side; git does not preserve mtime, so `theirs` comes from the
 *   lock's recorded `modifiedAt` rather than from the clone's file dates.
 * - **publish** — skills only this machine has. Per-machine buckets are excluded, and each row
 *   carries its provenance so an unexplained local dir is not blessed into the shared store by
 *   reflex.
 */
export function computeSyncPlan({ ops, refs, local, bucketOf, deleted }: SyncPlanInput): SyncPlan {
  const refAt = new Map(refs.map((r) => [r.name, r.modifiedAt]));
  const localAt = new Map(local.map((s) => [s.name, s.modifiedAt]));
  const inLock = new Set(refs.map((r) => r.name));

  const conflicts = ops
    .filter((o) => o.conflict === true)
    .map((o): Conflict => {
      const mineAt = localAt.get(o.name);
      const theirsAt = refAt.get(o.name);
      return { name: o.name, reason: o.reason, newer: newerSide(mineAt, theirsAt), mineAt, theirsAt };
    });

  const publish = local
    .filter((s) => !inLock.has(s.name) && !deleted.has(s.name) && bucketOf(s.name) === "shared")
    .map((s): Publishable => ({ name: s.name, tracked: s.lockEntry !== undefined }));

  return { conflicts, publish };
}

/** Undefined rather than a guess: one missing timestamp means the comparison is meaningless. */
function newerSide(mineAt?: string, theirsAt?: string): Side | undefined {
  if (mineAt === undefined || theirsAt === undefined) return undefined;
  if (mineAt === theirsAt) return undefined;
  return mineAt > theirsAt ? "mine" : "theirs";
}
