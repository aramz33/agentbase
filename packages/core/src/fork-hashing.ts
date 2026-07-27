// Pure logic (no FS): pristine / forked / collision / authored / no-source classifier.
// Never clobber a hand-edited skill (e.g. `handoff` = forked).
// Baseline = the bytes agentbase last wrote to THIS machine, never an upstream fetch.
// → wiki/fork-hashing.md · docs/hash-normalization.md
import { createHash } from "node:crypto";
import type { SkillRef } from "./types.js";

/** One file of a skill folder. The FS walk lives in the adapter; this module is pure. */
export interface FileEntry {
  /** POSIX-separated path relative to the skill dir. */
  path: string;
  content: Buffer;
}

/**
 * Tags every hash we record. A normalization change would otherwise make every stored
 * baseline stale at once — and under the guard, every skill would silently read diverged
 * and apply would skip everything. With the tag, apply can demand a re-baseline instead.
 */
export const HASH_ALGO_VERSION = "v1";

const VOLATILE_NAMES = new Set([".DS_Store", "Thumbs.db"]);

/** Excluded from the hash: OS droppings and nested VCS state. */
export function isVolatile(path: string): boolean {
  const parts = path.split("/");
  if (parts.includes(".git")) return true;
  return VOLATILE_NAMES.has(parts[parts.length - 1] ?? "");
}

/** Folder fingerprint: `v1:<sha256 of the sorted path+digest manifest>`. */
export function hashFolder(files: readonly FileEntry[]): string {
  const manifest = files
    .filter((f) => !isVolatile(f.path))
    .map((f) => ({ path: f.path, digest: sha256(lfNormalize(f.content)) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((e) => `${e.path}\0${e.digest}\n`)
    .join("");
  return `${HASH_ALGO_VERSION}:${sha256(Buffer.from(manifest, "utf8"))}`;
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** CRLF -> LF so a checkout on a CRLF machine fingerprints identically. */
function lfNormalize(content: Buffer): Buffer {
  if (!content.includes(0x0d)) return content;
  const out = Buffer.allocUnsafe(content.length);
  let n = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === 0x0d && content[i + 1] === 0x0a) continue;
    out[n++] = content[i] as number;
  }
  return out.subarray(0, n);
}

export type SkillState = "pristine" | "forked" | "collision" | "authored" | "no-source";

export interface ClassifyInput {
  /** Repo side. `ref.skillFolderHash` is the hash of the bytes the repo holds. */
  ref: SkillRef;
  /** Hash of the bytes on THIS machine. Callers classify installed skills only. */
  diskHash: string;
  /** What agentbase last wrote here. Absent = agentbase has never applied this skill. */
  lastAppliedHash?: string;
}

/** The fork axis alone: may apply overwrite these bytes? Never short-circuits on origin. */
export type ForkState = "pristine" | "forked" | "collision";

/**
 * The three-hash test. This is what the file reconciler asks, and it asks it about EVERY
 * bytes-backed skill — `authored` ones included. `wiki/fork-hashing.md` scopes v1's guard as
 * "the 38 authored/forked incl. adam-vault, handoff", so an origin-based short-circuit here
 * would strip the guard from exactly the skills it was named for.
 */
export function forkState({ ref, diskHash, lastAppliedHash }: ClassifyInput): ForkState {
  // Baseline present: disk drifting from what WE wrote is a hand-edit.
  if (lastAppliedHash !== undefined) {
    return diskHash === lastAppliedHash ? "pristine" : "forked";
  }

  // No baseline: agentbase never wrote here. Matching the repo means nothing to do (adopt the
  // baseline); differing means we cannot tell a hand-edit from a stale install → never guess,
  // never overwrite. A missing repo hash lands here too and stays fail-closed.
  return diskHash === ref.skillFolderHash ? "pristine" : "collision";
}

/**
 * Fork axis + how the skill is delivered. `authored`/`no-source` mean "bytes layer, excluded
 * from PLUGIN replay" (→ wiki/fork-hashing.md states table) — not "apply skips it". The file
 * reconciler wants `forkState`; the package reconciler (v2) wants this.
 */
export function classify(input: ClassifyInput): SkillState {
  if (input.ref.originClass === "no-source") return "no-source";
  if (input.ref.originClass === "authored") return "authored";
  return forkState(input);
}
