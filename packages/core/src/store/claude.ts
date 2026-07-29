// The ClaudeStore — the ONLY I/O over ~/.agents + ~/.claude. Functions over StorePaths.
// Read contracts + the skill-bytes write primitive. Plugin/marketplace install + MCP
// write-back live in later chunks (apply / v2). → wiki/store-adapters.md
import {
  readFileSync,
  readdirSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  cpSync,
  symlinkSync,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, isAbsolute } from "node:path";
import type { StorePaths } from "./paths.js";
import { hashFolder, isVolatile, type FileEntry } from "../fork-hashing.js";
import type { Bucket } from "../overlay.js";
import type { DestinationSkill } from "../apply-plan.js";
import type {
  StoreState,
  SkillOnDisk,
  SkillLockEntry,
  InstalledPlugin,
  Marketplace,
  SkillRef,
} from "../types.js";

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

/**
 * Same read, but half-written JSON yields `undefined` instead of throwing.
 *
 * Only for the files `doctor` reports on: a truncated `installed_plugins.json` is precisely
 * the state you run `doctor` in, and one degraded check beats a dead command. The skill-lock
 * and `.claude.json` reads deliberately keep throwing — `lockfile.build` maps an entry-less
 * skill to `authored` and drops its sourceUrl, so a silent {} there would make `push` commit
 * a lock that erases every skill's provenance, and the MCP deny-gate would open on {}.
 */
function readJsonTolerant(path: string): Record<string, unknown> | undefined {
  try {
    return readJson(path);
  } catch {
    return undefined;
  }
}

/** A stray FILE where a skill dir belongs — `readdir` answers ENOTDIR, so nothing may walk it. */
function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/** Enumerate skill dirs and join `.skill-lock.json`; dirs with no entry = the untracked ones. */
export function readSkills(paths: StorePaths): SkillOnDisk[] {
  const lock = readJson(paths.skillLock);
  const lockSkills = (lock?.skills ?? {}) as Record<string, SkillLockEntry>;
  if (!existsSync(paths.agentsSkills)) return [];
  return readdirSync(paths.agentsSkills, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => ({
      name: d.name,
      dir: join(paths.agentsSkills, d.name),
      lockEntry: lockSkills[d.name],
      modifiedAt: skillModifiedAt(join(paths.agentsSkills, d.name)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Skill dirs that accumulate machine-local state — synced they would be pure push-noise.
 * `learned/` is a TOP-LEVEL skill dir on a real store, so the exclusion is dir-level.
 * Claude-specific knowledge, hence adapter-side: overlay only layers → wiki/overlay-and-secrets.md
 */
const PER_MACHINE_SKILL_DIRS = new Set(["learned"]);

export function classifySkillDir(name: string): Bucket {
  return PER_MACHINE_SKILL_DIRS.has(name) ? "per-machine" : "shared";
}

/** Walk a skill dir into the pure hasher's input. Volatile files never reach it. */
export function readSkillFiles(dir: string): FileEntry[] {
  const out: FileEntry[] = [];
  const walk = (abs: string, rel: string): void => {
    for (const d of readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (isVolatile(childRel)) continue;
      // ponytail: symlinks inside a skill dir are skipped, not followed — no cycle handling
      // until a real skill ships one.
      if (d.isDirectory()) walk(join(abs, d.name), childRel);
      else if (d.isFile()) out.push({ path: childRel, content: readFileSync(join(abs, d.name)) });
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out;
}

/** The fingerprint agentbase records and compares → fork-guard. */
export function hashSkillDir(dir: string): string {
  return hashFolder(readSkillFiles(dir));
}

/**
 * Is this skill in the store — whatever kind of entry it is?
 *
 * `existsSync` follows links deliberately. `readSkills` filters on `isDirectory()`, which a
 * symlinked entry answers false to; that is right for *enumeration* (it mirrors what `push`
 * would carry) and wrong for every question of the shape "is it still there", because that
 * answer decides whether a name gets tombstoned. Asking `readSkills` cost us both directions
 * at once: `push --prune` tombstoned a live symlinked skill and dropped its bytes, while
 * `apply --prune` could neither remove nor report the same one. → LOG#^review-block-on-removal
 */
export function skillPresent(name: string, paths: StorePaths): boolean {
  return existsSync(join(paths.agentsSkills, name));
}

/**
 * Can an absence be believed at all right now?
 *
 * With the store root gone — unmounted volume, a `~/.agents` on external media, a move in
 * progress — `skillPresent` answers false for every name in the lock, and a caller that reads
 * that as "the user deleted these" acts on a store it cannot see. `readSkills` already returns
 * `[]` in the same situation, so nothing else notices either. An unknown absence is not a
 * deletion, the same way an unknown divergence is not a clean one. → LOG#^round-trip-net-branch
 */
export function storeReadable(paths: StorePaths): boolean {
  return existsSync(paths.agentsSkills);
}

/**
 * The same question one name down: can THIS name's absence be believed?
 *
 * `storeReadable` only catches the whole root going away. A single skill that is a symlink onto
 * external media — the Obsidian-vault case `inspectLink` documents below — reads `skillPresent`
 * false the moment its target is unreachable, while the root is perfectly readable. `push` then
 * tombstones that one name and deletes its bytes everywhere, over a volume that was merely
 * unmounted. An unknown absence is not a deletion, at either scale.
 *
 * Only `push` asks: it is the side that CREATES tombstones. `apply --prune` and `status` require
 * presence before they remove, so a dangling link makes them skip — the safe direction already.
 */
export function absenceIsKnowable(name: string, paths: StorePaths): boolean {
  const p = join(paths.agentsSkills, name);
  // no entry at all → really gone · entry whose target resolves → present · dangling → unknown
  return lstatSync(p, { throwIfNoEntry: false }) === undefined || existsSync(p);
}

/**
 * The planner's destination half: what this machine holds for everything the lock names.
 *
 * One reading, three callers. `apply`, `status` and `sync` each grew their own copy of this
 * loop and they had already diverged — `status` filtered through `readSkills`, whose
 * `isDirectory()` answers false for a symlinked store entry, so the same store produced a
 * different plan depending on which command asked. Presence is `skillPresent`: a skill that is
 * there is there, whatever kind of entry it is.
 *
 * `knownHashes` exists for `status` alone, which hashes the whole store once for three
 * separate questions — without it that command would hash every lock-named skill twice.
 */
export function readDestination(
  paths: StorePaths,
  refs: readonly SkillRef[],
  baselines: Record<string, string>,
  knownHashes?: ReadonlyMap<string, string>,
): Map<string, DestinationSkill> {
  const dest = new Map<string, DestinationSkill>();
  for (const ref of refs) {
    const dir = join(paths.agentsSkills, ref.name);
    if (!skillPresent(ref.name, paths)) continue; // absent → the planner installs
    dest.set(ref.name, {
      diskHash: knownHashes?.get(ref.name) ?? hashSkillDir(dir),
      lastAppliedHash: baselines[ref.name],
      hasNestedGit: existsSync(join(dir, ".git")),
    });
  }
  return dest;
}

/**
 * Latest mtime across a skill's non-volatile files, ISO — `sync`'s newest-wins input.
 *
 * The dir's own mtime will not do: it moves when entries are added or removed, not when a
 * file's content changes. Stat-only walk rather than reusing `readSkillFiles`, which reads
 * every byte to hash it.
 */
export function skillModifiedAt(dir: string): string | undefined {
  if (!existsSync(dir)) return undefined;
  let latest = 0;
  const walk = (abs: string, rel: string): void => {
    for (const d of readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (isVolatile(childRel)) continue;
      if (d.isDirectory()) walk(join(abs, d.name), childRel);
      else if (d.isFile()) {
        const ms = statSync(join(abs, d.name)).mtimeMs;
        if (ms > latest) latest = ms;
      }
    }
  };
  walk(dir, "");
  return latest > 0 ? new Date(latest).toISOString() : undefined;
}

/** Flatten `name@marketplace` → one instance (prefer user scope). */
export function readPlugins(paths: StorePaths): InstalledPlugin[] {
  const data = readJsonTolerant(paths.installedPlugins);
  const plugins = (data?.plugins ?? {}) as Record<string, Array<Record<string, unknown>>>;
  const out: InstalledPlugin[] = [];
  for (const [key, instances] of Object.entries(plugins)) {
    const at = key.lastIndexOf("@");
    const inst = instances.find((i) => i.scope === "user") ?? instances[0];
    if (!inst) continue;
    out.push({
      name: key.slice(0, at),
      marketplace: key.slice(at + 1),
      scope: String(inst.scope ?? ""),
      version: String(inst.version ?? ""),
      gitCommitSha: String(inst.gitCommitSha ?? ""),
      installPath: String(inst.installPath ?? ""),
    });
  }
  return out.sort((a, b) =>
    `${a.name}@${a.marketplace}`.localeCompare(`${b.name}@${b.marketplace}`),
  );
}

/**
 * Skill names an installed plugin already surfaces (Claude Code namespaces them
 * `<plugin>:<name>`). A store skill with no `~/.claude/skills` entry is therefore not
 * automatically invisible — on the real store 8 of the 32 unlinked dirs arrive this way.
 *
 * Directory presence is a proxy, not proof: whether Claude Code registers a skill also
 * depends on its `SKILL.md` frontmatter, which is the installer's contract to read, not ours.
 * `verification-loop` ships a frontmatter-less SKILL.md and is not surfaced. Hence "likely
 * covered" in the report, never "covered". → doctor
 *
 * ponytail: a plugin turned off in `~/.claude/settings.json` (`enabledPlugins: false`) keeps
 * its `skills/` dir on disk and is credited here just the same — the second way this
 * over-credits. Read that file when a real machine is bitten, not before.
 */
export function readPluginSkillNames(paths: StorePaths): Set<string> {
  const names = new Set<string>();
  for (const p of readPlugins(paths)) {
    // An entry with no installPath yields `join("", "skills")` = "skills", which resolves
    // against process.cwd() — the verdict would depend on where the command was run from.
    if (!isAbsolute(p.installPath)) continue;
    const dir = join(p.installPath, "skills");
    if (!existsSync(dir)) continue;
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.isDirectory() && !d.name.startsWith(".")) names.add(d.name);
    }
  }
  return names;
}

export function readMarketplaces(paths: StorePaths): Marketplace[] {
  const data = readJsonTolerant(paths.knownMarketplaces);
  if (!data) return [];
  return Object.entries(data as Record<string, { source?: Record<string, string>; installLocation?: string }>)
    .map(([name, m]) => {
      const src = m.source ?? {};
      return {
        name,
        sourceKind: src.source === "github" ? ("github" as const) : ("git" as const),
        repo: src.repo,
        url: src.url,
        installLocation: m.installLocation ?? "",
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Names under `~/.claude/skills` — the link layer, not the store.
 *
 * Symlinks are kept, not resolved-then-filtered: `readdir` reports them by lstat, so a
 * DANGLING link still answers `isSymbolicLink()`, and that is precisely what `doctor` hunts.
 * Plain files are dropped — a stray note in there is not a skill, and hashing it would throw.
 */
export function readClaudeSkillNames(paths: StorePaths): string[] {
  if (!existsSync(paths.claudeSkills)) return [];
  return readdirSync(paths.claudeSkills, { withFileTypes: true })
    .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
}

/** Marketplace checkouts on disk. Orphans = these minus `known_marketplaces.json`. */
export function readMarketplaceDirs(paths: StorePaths): string[] {
  if (!existsSync(paths.marketplacesDir)) return [];
  return readdirSync(paths.marketplacesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
}

/**
 * Remove a skill this machine holds — the only destructive write in the adapter, reached only
 * from `apply --prune` behind a typed confirmation.
 *
 * The link is removed **only when it is still ours**: `inspectLink` calls a link pointing
 * somewhere else `foreign`, and one of the real store's entries is a symlink into an Obsidian
 * vault. Deleting the store dir out from under a foreign link is not this function's call
 * either — it leaves the link dangling and `doctor` reports it, which is the same treatment
 * apply already gives that case rather than repairing someone else's artifact.
 */
export function removeSkill(name: string, paths: StorePaths): "removed" | "skipped" {
  const link = inspectLink(name, paths);
  // EXACTLY what `ensureSymlink` refuses to overwrite, and for the same reason: those three are
  // someone else's artifact, so dropping the store dir under one would leave the skill live in
  // `~/.claude` while apply reported it gone and `doctor` still said `ok`. Leaving the bytes is
  // defensible; claiming the removal is not.
  //
  // `stale` and `copy` are NOT in that set — apply's own writer replaces both, so they are ours
  // to remove. Skipping them buried the name on this machine forever: no ref left to publish,
  // and `apply --prune` refusing it on every later run. → LOG#^review-block-on-removal
  if (link === "foreign" || link === "divergent" || link === "dangling") return "skipped";
  if (link !== "missing") {
    rmSync(join(paths.claudeSkills, name), { recursive: true, force: true });
  }
  rmSync(join(paths.agentsSkills, name), { recursive: true, force: true });
  return "removed";
}

export function readState(paths: StorePaths): StoreState {
  return {
    skills: readSkills(paths),
    plugins: readPlugins(paths),
    marketplaces: readMarketplaces(paths),
  };
}

/** v1 deny-gate: MCP server NAMES only (top-level + per-project), never values. */
export function readMcpServerNames(paths: StorePaths): string[] {
  const data = readJson(paths.claudeJson);
  if (!data) return [];
  const names = new Set<string>();
  const top = (data.mcpServers ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(top)) names.add(k);
  const projects = (data.projects ?? {}) as Record<string, { mcpServers?: Record<string, unknown> }>;
  for (const proj of Object.values(projects)) {
    for (const k of Object.keys(proj?.mcpServers ?? {})) names.add(k);
  }
  return [...names].sort();
}

/**
 * Install skill bytes: stage → atomic rename into the agents store, then ensure the
 * ~/.claude/skills symlink. The hash-guard (never clobber a fork) and skip-if-unchanged
 * live in fork-guard + the file-reconciler (later chunks) — this primitive is unconditional.
 *
 * ponytail: rm+rename has a sub-ms non-atomic gap on dir REPLACE (rename is atomic only for
 * create / empty dest). True atomic dir-exchange (renameat2 RENAME_EXCHANGE) isn't exposed by
 * node — upgrade there if a live reader ever observes half-state.
 */
export function stageAndSwapSkill(name: string, srcDir: string, paths: StorePaths): LinkResult {
  const dest = join(paths.agentsSkills, name);
  const staging = join(paths.agentsSkills, ".staging");
  mkdirSync(staging, { recursive: true });
  const staged = join(staging, name);
  rmSync(staged, { recursive: true, force: true });
  cpSync(srcDir, staged, { recursive: true });
  rmSync(dest, { recursive: true, force: true });
  renameSync(staged, dest);
  return ensureSymlink(name, paths);
}

export type LinkResult =
  | "linked"
  | "already"
  /** points somewhere that is neither store — someone else owns it. */
  | "skipped-foreign"
  /** a real directory whose content differs from the store copy. */
  | "skipped-divergent";

function resolve(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined; // absent, or a dangling symlink
  }
}

/** What `~/.claude/skills/<name>` currently is, relative to its store twin. */
export type LinkState =
  /** already resolves to the store copy. */
  | "ok"
  /** no entry at all — on the real store, 32 skills. */
  | "missing"
  /** a symlink resolving to nothing. */
  | "dangling"
  /** a symlink into a store we manage, but not at this skill. */
  | "stale"
  /**
   * Not ours to touch: a symlink somewhere else entirely (`candidature`, into an Obsidian
   * vault), or a plain file squatting the name.
   */
  | "foreign"
  /** a real directory whose bytes differ from the store copy. */
  | "divergent"
  /** a real directory whose bytes match — a copy where a link belongs. */
  | "copy";

/**
 * Read-only classifier — the single comparison both `ensureSymlink` and `doctor` ask.
 *
 * Compared by realpath, not by readlink string: a relative link, or /tmp vs /private/tmp,
 * resolves to the same inode while comparing unequal, and would be replaced for nothing.
 */
export function inspectLink(name: string, paths: StorePaths): LinkState {
  const link = join(paths.claudeSkills, name);
  const target = join(paths.agentsSkills, name);

  let st;
  try {
    st = lstatSync(link);
  } catch {
    return "missing";
  }

  if (!st.isSymbolicLink()) {
    // Neither side may be walked blind. `doctor` is what you run when the config is broken,
    // so a stray file at either path has to become a verdict, not an ENOTDIR stack.
    if (!st.isDirectory()) return "foreign";
    if (isFile(target)) return "divergent";
    return hashSkillDir(link) === hashSkillDir(target) ? "copy" : "divergent";
  }

  const dest = resolve(link);
  if (dest === undefined) return "dangling";
  const realTarget = resolve(target);
  if (realTarget !== undefined && dest === realTarget) return "ok";

  // Ours to fix only if it already points inside a store we manage.
  const stores = [resolve(paths.agentsSkills), resolve(paths.claudeSkills)].filter(
    (s): s is string => s !== undefined,
  );
  return stores.some((root) => dest.startsWith(root + "/")) ? "stale" : "foreign";
}

/**
 * Point ~/.claude/skills/<name> at ~/.agents/skills/<name> — but never at the cost of
 * something we do not own.
 *
 * The unguarded version removed anything that was not already the exact link, which on the
 * real store means: 3 real directories whose content DIFFERS from their store twin
 * (`humanizer`, `teacher-off`, `teacher-on`) deleted, and `candidature` — a symlink into an
 * Obsidian vault — silently repointed. Neither is apply's call to make; a divergent copy is a
 * messy config, and cleanup belongs to `doctor`, deliberately. → LOG 2026-07-27
 *
 * `dangling` collapses into `skipped-foreign` rather than being repaired: apply only reaches
 * here for a skill it has just written, so the target exists — a broken link sitting at that
 * name is someone else's artifact. `doctor` reads `inspectLink` and reports the two apart.
 */
export function ensureSymlink(name: string, paths: StorePaths): LinkResult {
  const link = join(paths.claudeSkills, name);
  const target = join(paths.agentsSkills, name);
  mkdirSync(paths.claudeSkills, { recursive: true });

  const state = inspectLink(name, paths);
  if (state === "ok") return "already";
  if (state === "divergent") return "skipped-divergent";
  if (state === "foreign" || state === "dangling") return "skipped-foreign";

  if (state !== "missing") rmSync(link, { recursive: true, force: true });
  symlinkSync(target, link);
  return "linked";
}
