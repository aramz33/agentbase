// The env repo writer (I/O): skeleton + skill bytes + the tree the secret gate scans.
// Layout → wiki/lockfile-schema.md. Bytes are the source of truth; the lock is a manifest.
import {
  mkdirSync,
  writeFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  cpSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { isVolatile, type FileEntry } from "./fork-hashing.js";
import type { SkillOnDisk } from "./types.js";

export const SKILLS_DIR = "skills";
export const PLUGIN_CACHE_DIR = "plugin-cache";
export const LOCK_FILE = "agentbase.lock.json";
export const META_FILE = join(".agentbase", "meta.json");

const GITIGNORE = `# per-machine + LOCAL — never synced
machine.local.json
.DS_Store
`;

/** Idempotent. Safe to re-run on an already-initialised repo. */
export function ensureSkeleton(repoPath: string): void {
  mkdirSync(join(repoPath, SKILLS_DIR), { recursive: true });
  mkdirSync(join(repoPath, PLUGIN_CACHE_DIR), { recursive: true });
  mkdirSync(join(repoPath, ".agentbase"), { recursive: true });
  if (!existsSync(join(repoPath, ".gitignore"))) {
    writeFileSync(join(repoPath, ".gitignore"), GITIGNORE);
  }
  if (!existsSync(join(repoPath, META_FILE))) {
    writeFileSync(
      join(repoPath, META_FILE),
      JSON.stringify({ schemaVersion: 1, missingSecrets: [] }, null, 2) + "\n",
    );
  }
  // git will not track an empty dir; these two must survive a clone.
  for (const d of [SKILLS_DIR, PLUGIN_CACHE_DIR]) {
    const keep = join(repoPath, d, ".gitkeep");
    if (!existsSync(keep)) writeFileSync(keep, "");
  }
}

/**
 * Mirror this machine's shared skills into `skills/`.
 *
 * `cpSync` with a filter — NOT a walk that rebuilds files from `readSkillFiles`. That walk
 * drops file modes (86 executables in the real store would land non-executable on the other
 * device) and skips symlinks. The filter keeps both and still excludes `.git`, which
 * matters: one real skill (`humanizer`) carries a nested repo, and copying it would make git
 * record an embedded gitlink — the skill's bytes would silently never commit.
 *
 * Additive, not wholesale: a skill the pusher does not have is left in place. The old delete
 * loop made the store mirror whichever machine pushed last, so a push from a second machine
 * erased every skill only the first one had. The lock stays consistent because
 * `lockfile.mergeUnion` re-references what survives here. Removal is `--prune`, never this
 * path → ARCHITECTURE Constraints, LOG 2026-07-27 query.
 *
 * ponytail: re-copies every skill each push (~22MB). Git still commits nothing when content
 * is unchanged, so the cost is local I/O only. Hash-skip if that ever shows up in a profile.
 */
export function writeSkillBytes(repoPath: string, skills: readonly SkillOnDisk[]): void {
  const dest = join(repoPath, SKILLS_DIR);
  mkdirSync(dest, { recursive: true });

  for (const skill of skills) {
    const target = join(dest, skill.name);
    rmSync(target, { recursive: true, force: true });
    cpSync(skill.dir, target, {
      recursive: true,
      filter: (src) => {
        const rel = relative(skill.dir, src).split(sep).join("/");
        return rel === "" || !isVolatile(rel);
      },
    });
  }
}

/**
 * The one path that removes bytes from the env repo. Deliberately not part of
 * `writeSkillBytes`: that function is additive by constraint, and the reason it is additive is
 * that an implicit delete loop once made the store mirror whichever machine pushed last.
 *
 * A tombstone alone would not be enough — `mergeUnion` drops a previous ref only when the
 * bytes are gone (`repoSkills`), so leaving them behind would keep the skill re-referencable
 * by any machine that pushes next. → LOG#^removal-tombstones
 */
export function removeSkillBytes(repoPath: string, names: readonly string[]): void {
  for (const name of names) {
    rmSync(join(repoPath, SKILLS_DIR, name), { recursive: true, force: true });
  }
}

export interface Meta {
  schemaVersion: 1;
  /** values the overlay stripped before committing — `doctor`'s re-entry checklist. */
  missingSecrets: string[];
}

/**
 * `undefined` covers absent, unreadable AND half-written. Its only reader is `doctor`'s
 * secrets check, which already renders `undefined` as one honest `unknown` — a truncated
 * meta.json is exactly the state someone runs `doctor` in, and a stack trace there answers
 * nothing.
 */
export function readMeta(repoPath: string): Meta | undefined {
  const path = join(repoPath, META_FILE);
  if (!existsSync(path)) return undefined;
  try {
    const m = JSON.parse(readFileSync(path, "utf8")) as Meta;
    return m.schemaVersion === 1 ? m : undefined;
  } catch {
    return undefined;
  }
}

/** Where a skill's bytes live in the repo. The `apply` direction's only path builder. */
export function skillDir(repoPath: string, name: string): string {
  return join(repoPath, SKILLS_DIR, name);
}

/** Skill names the repo actually carries bytes for. `.gitkeep` is a file, so dirs-only suffices. */
export function listSkills(repoPath: string): string[] {
  const dest = join(repoPath, SKILLS_DIR);
  if (!existsSync(dest)) return [];
  return readdirSync(dest, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
}

export function writeLock(repoPath: string, serialized: string): void {
  writeFileSync(join(repoPath, LOCK_FILE), serialized);
}

/** The lock currently in the repo, if any. Callers compare before rewriting. */
export function readLock(repoPath: string): string | undefined {
  const path = join(repoPath, LOCK_FILE);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/**
 * Everything about to be committed, as the pure scanner's input. `.git` is excluded — the
 * gate reviews the working tree, not git's own object store.
 */
export function readTree(repoPath: string): FileEntry[] {
  const out: FileEntry[] = [];
  const walk = (abs: string, rel: string): void => {
    for (const d of readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (childRel === ".git" || childRel.startsWith(".git/")) continue;
      if (d.isDirectory()) walk(join(abs, d.name), childRel);
      else if (d.isFile()) out.push({ path: childRel, content: readFileSync(join(abs, d.name)) });
    }
  };
  if (existsSync(repoPath)) walk(repoPath, "");
  return out;
}
