// Pure planner: target (the lock) vs destination (this machine) → op list. No FS, no imports
// from store/ — the seam stays one-way. Making this pure is what makes `--dry-run` free and
// the whole decision surface golden-testable. → wiki/apply-engine.md
import { forkState } from "./fork-hashing.js";
import type { SkillRef, MarketplaceEntry, PluginEntry } from "./types.js";

export type OpKind = "install" | "relink" | "skip";

export interface Op {
  kind: OpKind;
  name: string;
  reason: string;
  /**
   * A skip `sync` can resolve by choosing a side. Set for the two byte-divergence skips only:
   * "no bytes in repo" has nothing to choose between, and a nested git repo would be destroyed
   * by taking theirs whichever way the user picked. A flag, not a string match on `reason`.
   */
  conflict?: boolean;
}

/** What this machine currently holds for one skill. `diskHash` absent = the skill isn't here. */
export interface DestinationSkill {
  diskHash?: string;
  lastAppliedHash?: string;
  /** a nested repo inside the skill dir — the push filter strips it, so a write would erase it. */
  hasNestedGit?: boolean;
}

export interface PlanInput {
  /** target: the lock's skill refs. */
  refs: readonly SkillRef[];
  /** destination: name → on-disk state. Missing key = absent on this machine. */
  dest: ReadonlyMap<string, DestinationSkill>;
  /** source: names the repo actually carries bytes for. A ref without bytes cannot be installed. */
  repoSkills: ReadonlySet<string>;
}

/**
 * Additive by construction: a skill on this machine but absent from the lock produces no op.
 * Removal is `--prune` only, and never on the hook path → ARCHITECTURE Constraints.
 *
 * Keyed on bytes, never on link state. ~32 of the real store's skills have no
 * `~/.claude/skills` entry; treating that as a `relink` op would make apply "repair" a messy
 * config behind the user's back. Cleanup is `doctor`'s job, deliberate and visible.
 * → LOG 2026-07-27
 */
export function computePlan({ refs, dest, repoSkills }: PlanInput): Op[] {
  const ops: Op[] = [];

  for (const ref of refs) {
    const d = dest.get(ref.name);

    if (!repoSkills.has(ref.name)) {
      ops.push({ kind: "skip", name: ref.name, reason: "no bytes in repo" });
      continue;
    }

    // Absent here: nothing to guard, nothing to lose.
    if (d?.diskHash === undefined) {
      ops.push({ kind: "install", name: ref.name, reason: "missing" });
      continue;
    }

    const state = forkState({ ref, diskHash: d.diskHash, lastAppliedHash: d.lastAppliedHash });
    if (state === "forked") {
      ops.push({ kind: "skip", name: ref.name, reason: "forked — guarded", conflict: true });
      continue;
    }
    if (state === "collision") {
      ops.push({
        kind: "skip",
        name: ref.name,
        reason: "collision — run agentbase sync",
        conflict: true,
      });
      continue;
    }

    // pristine: write only when the repo's bytes actually moved.
    if (d.diskHash === ref.skillFolderHash) continue;

    // The push filter drops `.git`, so the repo copy has none and the hashes still agree —
    // meaning this only fires on a machine that genuinely needs the write, where the swap
    // would delete a real nested repo. Skip loudly rather than lose it.
    if (d.hasNestedGit) {
      ops.push({ kind: "skip", name: ref.name, reason: "nested git repo — would be erased" });
      continue;
    }

    ops.push({ kind: "relink", name: ref.name, reason: "bytes changed" });
  }

  return ops;
}

// --- package reconciler (plugins + marketplaces) ---

export interface PluginOp {
  kind: "marketplace" | "plugin";
  /** exactly what gets handed to the CLI: a fetch URL, or `name@marketplace`. */
  arg: string;
  /** the name to look for afterwards — a marketplace's own manifest names it, not its URL. */
  name: string;
}

export interface PluginPlanInput {
  marketplaces: readonly MarketplaceEntry[];
  plugins: readonly PluginEntry[];
  haveMarketplaces: ReadonlySet<string>;
  /** `name@marketplace` for everything already installed here. */
  havePlugins: ReadonlySet<string>;
}

/**
 * Missing marketplaces first, then missing plugins — a plugin cannot install from a
 * marketplace the machine has not registered. Additive like the file reconciler: a plugin
 * installed here but absent from the lock is left alone.
 *
 * Shas are deliberately not compared. Installs are unpinned (no CLI accepts a commit), so two
 * machines legitimately hold different shas for the same plugin, and treating that as drift
 * would reinstall every plugin on every apply.
 */
export function computePluginPlan(i: PluginPlanInput): PluginOp[] {
  const ops: PluginOp[] = [];
  for (const m of i.marketplaces) {
    if (!i.haveMarketplaces.has(m.name) && m.fetchUrl) {
      ops.push({ kind: "marketplace", arg: m.fetchUrl, name: m.name });
    }
  }
  for (const p of i.plugins) {
    const id = `${p.name}@${p.marketplace}`;
    if (!i.havePlugins.has(id)) ops.push({ kind: "plugin", arg: id, name: id });
  }
  return ops;
}

const SIGN: Record<OpKind, string> = { install: "+", relink: "~", skip: "!" };

/** The frozen plan format → wiki/cli-ux.md. */
export function render(ops: readonly Op[]): string {
  const width = Math.max(0, ...ops.map((o) => o.name.length));
  return ops
    .map((o) => `${SIGN[o.kind]} ${o.kind.padEnd(7)} ${o.name.padEnd(width)}  (${o.reason})`)
    .join("\n");
}

/** Ops that mutate the machine. `skip` is a report, not work. */
export function writes(ops: readonly Op[]): Op[] {
  return ops.filter((o) => o.kind !== "skip");
}
