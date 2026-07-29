// What apply last wrote to THIS device: ~/.agentbase/result-manifest.json. Per-machine,
// never synced, and the home of the fork baseline → wiki/apply-engine.md
//
// `lastApplied` is load-bearing, not bookkeeping. Without it `classify` takes its no-baseline
// branch, where any local edit reads `collision` instead of `forked` and apply skips forever
// — the "device B never converges" failure. → LOG 2026-07-27
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from "node:fs";
import type { StorePaths } from "./store/paths.js";

export interface FailedOp {
  name: string;
  error: string;
}

export interface ResultManifest {
  schemaVersion: 1;
  appliedAt: string;
  /** skill name → the hash agentbase last put on disk here (algo-tagged, e.g. `v1:…`). */
  lastApplied: Record<string, string>;
  /** ops that did not land; `doctor`/`status` report these. Re-running apply retries them. */
  failed: FailedOp[];
}

export const EMPTY: ResultManifest = {
  schemaVersion: 1,
  appliedAt: "",
  lastApplied: {},
  failed: [],
};

export function read(paths: StorePaths): ResultManifest | undefined {
  if (!existsSync(paths.resultManifest)) return undefined;
  const m = JSON.parse(readFileSync(paths.resultManifest, "utf8")) as ResultManifest;
  return m.schemaVersion === 1 ? m : undefined;
}

/**
 * Written through a temp file and renamed, because `read` parses without a guard on purpose:
 * a swallowed manifest would make `apply` plan from `{}` and re-collide every skill. A torn
 * write therefore wedges every command, and the only way out is the hand-edit the prune path
 * exists to eliminate. `rename` within the same dir is atomic, so a reader sees one version or
 * the other — never half of one. `apply --prune` writes this file twice in a run.
 */
export function write(paths: StorePaths, manifest: ResultManifest): void {
  mkdirSync(paths.agentbaseHome, { recursive: true });
  const tmp = `${paths.resultManifest}.tmp`;
  writeFileSync(tmp, JSON.stringify(manifest, null, 2) + "\n");
  renameSync(tmp, paths.resultManifest);
}

/** The baseline map, or `{}` when this device has never applied. */
export function baselines(paths: StorePaths): Record<string, string> {
  return read(paths)?.lastApplied ?? {};
}
