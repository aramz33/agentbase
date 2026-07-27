// Pure logic (no FS): build / parse / serialize / diff `agentbase.lock.json`.
// The lock is a MANIFEST + drift-oracle, NOT the source of truth (skills are bytes).
// → wiki/lockfile-schema.md · LOG "sync = split by store"
import type {
  Lock,
  LockDiff,
  DiffSection,
  MarketplaceEntry,
  PluginEntry,
  SkillOnDisk,
  SkillRef,
  StoreState,
} from "./types.js";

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
        ? { name: m.name, applyClass: "git-checkout", fetchUrl: `https://github.com/${m.repo}.git` }
        : { name: m.name, applyClass: "reclone-url@sha", fetchUrl: m.url ?? "" },
    )
    .sort(byName);

  // plugins fetch via the single path (reclone-url@sha); URL comes from their marketplace.
  const mktUrl = new Map(marketplaces.map((m) => [m.name, m.fetchUrl]));
  const plugins: PluginEntry[] = state.plugins
    .map((p): PluginEntry => ({
      name: p.name,
      marketplace: p.marketplace,
      gitCommitSha: p.gitCommitSha,
      applyClass: "reclone-url@sha",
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
      return ref;
    })
    .sort(byName);

  return {
    schemaVersion: 1,
    minWrapperVersion: opts.minWrapperVersion ?? "0.1.0",
    generatedAt: opts.now ?? new Date().toISOString(),
    marketplaces,
    plugins,
    skills,
  };
}

export function parse(json: string): Lock {
  const obj = JSON.parse(json) as Record<string, unknown>;
  if (!obj || typeof obj !== "object") throw new Error("lockfile.parse: not an object");
  if (obj.schemaVersion !== 1)
    throw new Error(`lockfile.parse: unsupported schemaVersion ${String(obj.schemaVersion)}`);
  for (const key of ["marketplaces", "plugins", "skills"] as const) {
    if (!Array.isArray(obj[key])) throw new Error(`lockfile.parse: missing array ${key}`);
  }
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
 */
export function sameContent(a: Lock, b: Lock): boolean {
  const strip = (l: Lock): string => serialize({ ...l, generatedAt: "" });
  return strip(a) === strip(b);
}

export function diff(a: Lock, b: Lock): LockDiff {
  return {
    marketplaces: sectionDiff(
      a.marketplaces, b.marketplaces,
      (m) => m.name,
      (x, y) => x.applyClass !== y.applyClass || x.fetchUrl !== y.fetchUrl,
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
