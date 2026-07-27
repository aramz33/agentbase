// Shared shapes. The lock is a MANIFEST + drift-oracle, NOT the source of truth
// (skills are bytes). → wiki/lockfile-schema.md

export type ApplyClass = "git-checkout" | "reclone-url@sha" | "json-fallback";
export type OriginClass = "sourced" | "forked" | "authored" | "no-source";

// --- agentbase.lock.json (portable, device-agnostic, machine paths stripped) ---

export interface MarketplaceEntry {
  name: string;
  applyClass: ApplyClass;
  fetchUrl: string;
}

export interface PluginEntry {
  name: string;
  marketplace: string;
  gitCommitSha: string;
  applyClass: ApplyClass;
  fetchUrl: string;
  originClass: "sourced";
  scope: string;
  version: string;
}

export interface SkillRef {
  name: string;
  originClass: OriginClass;
  sourceUrl?: string;
  skillPath?: string;
  /**
   * agentbase's OWN recomputed folder hash — populated at push once `fork-hashing`
   * lands, NOT the installer's `.skill-lock.json` value (different algorithm).
   * → wiki/fork-hashing.md
   */
  skillFolderHash?: string;
  /**
   * Latest mtime of the skill's files on the machine that pushed, ISO. `sync`'s newest-wins
   * default reads this: git does not preserve mtime, so a clone cannot supply it.
   */
  modifiedAt?: string;
}

export interface Lock {
  schemaVersion: 1;
  minWrapperVersion: string;
  generatedAt: string;
  marketplaces: MarketplaceEntry[];
  plugins: PluginEntry[];
  skills: SkillRef[];
}

// --- Raw store reads (machine-specific, pre-strip). Produced by the adapter,
//     consumed by lockfile.build. The seam: adapter does I/O, lockfile is pure. ---

export interface SkillLockEntry {
  source: string;
  sourceType: string;
  sourceUrl: string;
  skillPath: string;
  skillFolderHash: string;
  pluginName?: string;
}

export interface SkillOnDisk {
  name: string;
  dir: string;
  /** absent = one of the untracked dirs (authored / no-source). */
  lockEntry?: SkillLockEntry;
  /** latest mtime across the skill's non-volatile files, ISO. */
  modifiedAt?: string;
}

export interface InstalledPlugin {
  name: string;
  marketplace: string;
  scope: string;
  version: string;
  gitCommitSha: string;
  installPath: string;
}

export interface Marketplace {
  name: string;
  sourceKind: "github" | "git";
  repo?: string;
  url?: string;
  installLocation: string;
}

export interface StoreState {
  skills: SkillOnDisk[];
  plugins: InstalledPlugin[];
  marketplaces: Marketplace[];
}

// --- diff (feeds `status` + `apply --dry-run`) ---

export interface DiffSection<T> {
  added: T[];
  removed: T[];
  changed: T[];
}

export interface LockDiff {
  marketplaces: DiffSection<MarketplaceEntry>;
  plugins: DiffSection<PluginEntry>;
  skills: DiffSection<SkillRef>;
}
