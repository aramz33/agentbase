export const VERSION = "0.1.0";

export { ExitCode } from "./exit-codes.js";
export * from "./types.js";

// pure logic (no FS)
export * as lockfile from "./lockfile.js";
export * as overlay from "./overlay.js";
export * as forkHashing from "./fork-hashing.js";
export * as secretScan from "./secret-scan.js";
export type { Bucket } from "./overlay.js";
export type { SkillState, FileEntry } from "./fork-hashing.js";
export type { Hit } from "./secret-scan.js";

// I/O seam — the only FS/exec module (adapter). → wiki/store-adapters.md
export * as store from "./store/claude.js";
export { resolveStorePaths } from "./store/paths.js";
export type { StorePaths } from "./store/paths.js";

// I/O — env repo, git, per-machine state, single-flight
export * as git from "./git.js";
export * as repo from "./repo.js";
export * as config from "./config.js";
export * as mutex from "./mutex.js";
export type { Config } from "./config.js";
