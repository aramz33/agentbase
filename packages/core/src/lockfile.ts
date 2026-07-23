// Pure logic (no FS): build / parse / diff `agentbase.lock.json`.
// The lock is a MANIFEST + drift-oracle, NOT the source of truth (skills are bytes).
// Built in the leaves chunk. → wiki/lockfile-schema.md · LOG "sync = split by store"
export {};
