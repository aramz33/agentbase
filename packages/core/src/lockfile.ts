// Pure logic (no FS): build / parse / serialize / diff `agentbase.lock.json`.
// The lock is a MANIFEST + drift-oracle, NOT the source of truth (skills are bytes).
// → wiki/lockfile-schema.md · LOG "sync = split by store"
import type {
  Deletion,
  Lock,
  LockDiff,
  DiffSection,
  MarketplaceEntry,
  PluginEntry,
  SkillOnDisk,
  SkillRef,
  StoreState,
} from "./types.js";

/** The lock format this build writes. `parse` still reads 1. */
export const SCHEMA_VERSION = 2;

export interface BuildOptions {
  /** override for deterministic tests; defaults to now (ISO). */
  now?: string;
  minWrapperVersion?: string;
  /**
   * Supplied by push (the adapter's `hashSkillDir`) so this module stays pure — it never
   * touches the FS itself. Absent → refs carry no hash and the fork-guard falls back to
   * `collision` on a machine with no baseline, which is the fail-closed direction.
   */
  hashOf?: (skill: SkillOnDisk) => string;
  /**
   * Tombstones this run is adding. `push --prune` supplies them; every other caller supplies
   * none, and `mergeUnion` carries forward whatever the repo already held.
   */
  deletions?: readonly Deletion[];
}

const byName = (a: { name: string }, b: { name: string }): number =>
  a.name.localeCompare(b.name);

const pluginKey = (p: { name: string; marketplace: string }): string =>
  `${p.name}@${p.marketplace}`;

/** Map raw machine state → portable manifest. Strips absolute paths; deterministic order. */
export function build(state: StoreState, opts: BuildOptions = {}): Lock {
  const marketplaces: MarketplaceEntry[] = state.marketplaces
    .map((m): MarketplaceEntry =>
      m.sourceKind === "github"
        ? { name: m.name, fetchUrl: `https://github.com/${m.repo}.git` }
        : { name: m.name, fetchUrl: m.url ?? "" },
    )
    .sort(byName);

  // plugins fetch via the single path (reclone-url@sha); URL comes from their marketplace.
  const mktUrl = new Map(marketplaces.map((m) => [m.name, m.fetchUrl]));
  const plugins: PluginEntry[] = state.plugins
    .map((p): PluginEntry => ({
      name: p.name,
      marketplace: p.marketplace,
      gitCommitSha: p.gitCommitSha,
      fetchUrl: mktUrl.get(p.marketplace) ?? "",
      originClass: "sourced",
      scope: p.scope,
      version: p.version,
    }))
    .sort((a, b) => pluginKey(a).localeCompare(pluginKey(b)));

  const skills: SkillRef[] = state.skills
    .map((s): SkillRef => {
      const ref: SkillRef = {
        name: s.name,
        // authored/no-source split needs the adapter's classifier → collapse to authored here.
        originClass: s.lockEntry ? "sourced" : "authored",
      };
      if (s.lockEntry) {
        ref.sourceUrl = s.lockEntry.sourceUrl;
        ref.skillPath = s.lockEntry.skillPath;
        // the installer's own skillFolderHash is NEVER copied — different algorithm.
      }
      // agentbase's own `v1:`-tagged hash, recomputed here at push time.
      const hash = opts.hashOf?.(s);
      if (hash) ref.skillFolderHash = hash;
      if (s.modifiedAt) ref.modifiedAt = s.modifiedAt;
      return ref;
    })
    .sort(byName);

  return {
    schemaVersion: SCHEMA_VERSION,
    minWrapperVersion: opts.minWrapperVersion ?? "0.1.0",
    generatedAt: opts.now ?? new Date().toISOString(),
    marketplaces,
    plugins,
    skills,
    deletions: [...(opts.deletions ?? [])].sort(byName),
  };
}

/**
 * Union this machine's snapshot with what the repo already held.
 *
 * `build` is wholesale by construction — it maps only the pushing machine's state. Combined
 * with an additive `writeSkillBytes` that alone would leave the other machine's bytes present
 * in `skills/` but unreferenced by the lock, i.e. invisible to a fresh device. This restores
 * the reference. → repo.writeSkillBytes
 *
 * **Local wins on an overlapping key.** Two machines installing the same plugin land on
 * different `gitCommitSha` (installs are unpinned), so a "remote wins" or "newest wins" rule
 * would make the shas oscillate and defeat `sameContent`, committing junk every session.
 *
 * A `previous` skill whose bytes are no longer in the repo is dropped: a ref without bytes is
 * an entry `apply` can only skip.
 */
/**
 * `heldBaselines` is REQUIRED, and deliberately not defaulted: an empty set silently retires
 * every tombstone whose skill this machine holds, which is the resurrection the tombstones
 * exist to stop. Defaulted, `sync` — the lock's second writer — picked the unsafe value by
 * saying nothing. A required parameter makes the compiler name every caller.
 */
/**
 * The tombstones that survive this run — the union, less the ones re-creation retires.
 *
 * Split out of `mergeUnion` because it reads NO repo state: `push` has to know which names are
 * buried *before* it writes skill bytes (or it re-uploads what a tombstone merely conceals),
 * and it cannot reorder `mergeUnion` earlier to find out — `repoSkills` there is deliberately a
 * post-write read. Same map, two callers, so the two can never disagree.
 * → LOG#^review-block-on-removal
 */
export function tombstones(
  localSkillNames: readonly string[],
  localDeletions: readonly Deletion[],
  previousDeletions: readonly Deletion[] | undefined,
  heldBaselines: ReadonlySet<string>,
): Map<string, Deletion> {
  // Union first: the ones this run adds, plus everything the repo already carried. An existing
  // `at` is never re-stamped — `sameContent` compares serialized locks, so a re-stamp would
  // commit a lock every run and the hook path would push a no-op per session.
  const tomb = new Map<string, Deletion>();
  for (const d of previousDeletions ?? []) tomb.set(d.name, d);
  for (const d of localDeletions) if (!tomb.has(d.name)) tomb.set(d.name, d);

  // A tombstoned name this machine still holds WITHOUT a baseline is not the thing that was
  // deleted — it is new content under a reused name (re-created after a prune, or authored
  // here and never applied). Publishing it retires the tombstone. The baseline is the whole
  // signal: comparing the tombstone's `at` against a file mtime would compare two machines'
  // clocks, which is exactly what newest-wins refuses to do. → LOG#^removal-tombstones
  for (const name of localSkillNames) {
    if (tomb.has(name) && !heldBaselines.has(name)) tomb.delete(name);
  }
  return tomb;
}

export function mergeUnion(
  local: Lock,
  previous: Lock | undefined,
  repoSkills: ReadonlySet<string>,
  heldBaselines: ReadonlySet<string>,
): Lock {
  const keep = <T>(mine: T[], theirs: T[], key: (t: T) => string, extra: (t: T) => boolean) => {
    const seen = new Set(mine.map(key));
    return [...mine, ...theirs.filter((t) => !seen.has(key(t)) && extra(t))];
  };

  const tomb = tombstones(
    local.skills.map((s) => s.name),
    local.deletions,
    previous?.deletions,
    heldBaselines,
  );
  const buried = (s: { name: string }): boolean => !tomb.has(s.name);

  if (!previous) return { ...local, deletions: [...tomb.values()].sort(byName) };

  return {
    ...local,
    marketplaces: keep(local.marketplaces, previous.marketplaces, (m) => m.name, () => true).sort(
      byName,
    ),
    plugins: keep(local.plugins, previous.plugins, pluginKey, () => true).sort((a, b) =>
      pluginKey(a).localeCompare(pluginKey(b)),
    ),
    skills: keep(
      local.skills.filter(buried),
      previous.skills.filter(buried),
      (s) => s.name,
      (s) => repoSkills.has(s.name),
    ).sort(byName),
    deletions: [...tomb.values()].sort(byName),
  };
}

/**
 * Reads 1 and 2. A v1 lock carries no `deletions` and reads as none — it has to, because the
 * live store holds one and every command reads the lock before anything can rewrite it. A
 * hard reject would have wedged the machine at the bump with no way back through the CLI.
 *
 * `applyClass` on a v1 entry is simply not read: it is dropped by omission, not migrated.
 */
export function parse(json: string): Lock {
  const obj = JSON.parse(json) as Record<string, unknown>;
  if (!obj || typeof obj !== "object") throw new Error("lockfile.parse: not an object");
  if (obj.schemaVersion !== 1 && obj.schemaVersion !== SCHEMA_VERSION)
    throw new Error(`lockfile.parse: unsupported schemaVersion ${String(obj.schemaVersion)}`);
  for (const key of ["marketplaces", "plugins", "skills"] as const) {
    if (!Array.isArray(obj[key])) throw new Error(`lockfile.parse: missing array ${key}`);
  }
  if (!Array.isArray(obj.deletions)) obj.deletions = [];
  return obj as unknown as Lock;
}

/** Canonical, sorted-key JSON → byte-stable commits + clean diffs. */
export function serialize(lock: Lock): string {
  return JSON.stringify(sortKeys(lock), null, 2) + "\n";
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

/**
 * Content equality ignoring `generatedAt`, which moves on every run by construction.
 * Without this, push commits a new lock every time it runs even when nothing changed —
 * and on the hook path (a push per SessionEnd) the history becomes mostly no-op commits.
 * Identical content means the snapshot did not change, so its timestamp should not either.
 *
 * `modifiedAt`'s VALUE is stripped for the same reason: a `touch`, a re-checkout, or a tool
 * rewriting a file with identical bytes all move mtime without changing the snapshot. The hash
 * is what says the bytes moved — when it does, the lock rewrites and carries the fresh mtime.
 *
 * Its PRESENCE is not stripped. A lock written before timestamps existed carries none, and
 * blanking both sides would make it compare equal to a lock that has them — so the one push
 * that introduces them would decide nothing changed and never write them. Absent and
 * present-but-blank must stay distinguishable.
 */
export function sameContent(a: Lock, b: Lock): boolean {
  const strip = (l: Lock): string =>
    serialize({
      ...l,
      generatedAt: "",
      skills: l.skills.map((s) => (s.modifiedAt === undefined ? s : { ...s, modifiedAt: "" })),
    });
  return strip(a) === strip(b);
}

export function diff(a: Lock, b: Lock): LockDiff {
  return {
    marketplaces: sectionDiff(
      a.marketplaces, b.marketplaces,
      (m) => m.name,
      (x, y) => x.fetchUrl !== y.fetchUrl,
    ),
    plugins: sectionDiff(
      a.plugins, b.plugins,
      pluginKey,
      (x, y) => x.gitCommitSha !== y.gitCommitSha,
    ),
    // hash-gated: only a hash present on BOTH sides can prove a byte change. One side
    // missing means "unknown", never "changed" — a hash-less lock must not read as churn.
    skills: sectionDiff(
      a.skills, b.skills,
      (s) => s.name,
      (x, y) =>
        x.skillFolderHash !== undefined &&
        y.skillFolderHash !== undefined &&
        x.skillFolderHash !== y.skillFolderHash,
    ),
  };
}

function sectionDiff<T>(
  a: T[], b: T[],
  key: (t: T) => string,
  changed: (x: T, y: T) => boolean,
): DiffSection<T> {
  const am = new Map(a.map((t) => [key(t), t]));
  const bm = new Map(b.map((t) => [key(t), t]));
  return {
    added: b.filter((t) => !am.has(key(t))),
    removed: a.filter((t) => !bm.has(key(t))),
    changed: b.filter((t) => am.has(key(t)) && changed(am.get(key(t)) as T, t)),
  };
}
