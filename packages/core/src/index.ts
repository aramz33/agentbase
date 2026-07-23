export const VERSION = "0.1.0";

export { ExitCode } from "./exit-codes.js";
export * from "./types.js";

// pure logic (no FS)
export * as lockfile from "./lockfile.js";

// I/O seam — the only FS/exec module (adapter). → wiki/store-adapters.md
export * as store from "./store/claude.js";
export { resolveStorePaths } from "./store/paths.js";
export type { StorePaths } from "./store/paths.js";

// next tier — placeholders:
// export * as overlay from "./overlay.js";
// export * as forkHashing from "./fork-hashing.js";
