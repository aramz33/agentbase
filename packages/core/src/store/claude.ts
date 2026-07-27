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
  readlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { StorePaths } from "./paths.js";
import { hashFolder, isVolatile, type FileEntry } from "../fork-hashing.js";
import type { Bucket } from "../overlay.js";
import type {
  StoreState,
  SkillOnDisk,
  SkillLockEntry,
  InstalledPlugin,
  Marketplace,
} from "../types.js";

function readJson(path: string): Record<string, unknown> | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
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

/** Flatten `name@marketplace` → one instance (prefer user scope). */
export function readPlugins(paths: StorePaths): InstalledPlugin[] {
  const data = readJson(paths.installedPlugins);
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

export function readMarketplaces(paths: StorePaths): Marketplace[] {
  const data = readJson(paths.knownMarketplaces);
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
export function stageAndSwapSkill(name: string, srcDir: string, paths: StorePaths): void {
  const dest = join(paths.agentsSkills, name);
  const staging = join(paths.agentsSkills, ".staging");
  mkdirSync(staging, { recursive: true });
  const staged = join(staging, name);
  rmSync(staged, { recursive: true, force: true });
  cpSync(srcDir, staged, { recursive: true });
  rmSync(dest, { recursive: true, force: true });
  renameSync(staged, dest);
  ensureSymlink(name, paths);
}

/** Idempotently point ~/.claude/skills/<name> at ~/.agents/skills/<name>. */
export function ensureSymlink(name: string, paths: StorePaths): void {
  const link = join(paths.claudeSkills, name);
  const target = join(paths.agentsSkills, name);
  mkdirSync(paths.claudeSkills, { recursive: true });
  try {
    const st = lstatSync(link);
    if (st.isSymbolicLink() && readlinkSync(link) === target) return;
    rmSync(link, { recursive: true, force: true });
  } catch {
    // not present
  }
  symlinkSync(target, link);
}
