export const VERSION = "0.1.0";

export { ExitCode } from "./exit-codes.js";
export * from "./types.js";

// pure logic (no FS)
export * as lockfile from "./lockfile.js";
export * as overlay from "./overlay.js";
export * as forkHashing from "./fork-hashing.js";
export * as secretScan from "./secret-scan.js";
export * as applyPlan from "./apply-plan.js";
export * as syncPlan from "./sync-plan.js";
export * as tty from "./tty.js";
export type { Bucket } from "./overlay.js";
export type { SkillState, ForkState, FileEntry } from "./fork-hashing.js";
export type { Hit } from "./secret-scan.js";
export type { Op, OpKind, DestinationSkill, PluginOp } from "./apply-plan.js";
export type { Conflict, Publishable, SyncPlan, Side } from "./sync-plan.js";

// I/O seam — the only FS/exec module (adapter). → wiki/store-adapters.md
export * as store from "./store/claude.js";
export * as packages from "./store/plugins.js";
export { resolveStorePaths } from "./store/paths.js";
export type { StorePaths } from "./store/paths.js";
export type { LinkState, LinkResult } from "./store/claude.js";

// I/O — env repo, git, per-machine state, single-flight
export * as git from "./git.js";
export * as repo from "./repo.js";
export * as config from "./config.js";
export * as manifest from "./manifest.js";
export * as mutex from "./mutex.js";
export type { Config } from "./config.js";
export type { Meta } from "./repo.js";
export type { ResultManifest } from "./manifest.js";
