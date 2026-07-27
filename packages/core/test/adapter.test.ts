import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveStorePaths } from "../src/store/paths.js";
import {
  readState,
  readMcpServerNames,
  stageAndSwapSkill,
  readSkillFiles,
  hashSkillDir,
  classifySkillDir,
  ensureSymlink,
} from "../src/store/claude.js";
import { hashFolder } from "../src/fork-hashing.js";

/** Seed a sandbox $HOME with a small real-store subset. */
function seedHome(): string {
  const home = mkdtempSync(join(tmpdir(), "agentbase-"));
  const skills = join(home, ".agents", "skills");
  mkdirSync(join(skills, "caveman"), { recursive: true });
  writeFileSync(join(skills, "caveman", "SKILL.md"), "# caveman\n");
  mkdirSync(join(skills, "adam-vault"), { recursive: true }); // untracked
  writeFileSync(join(skills, "adam-vault", "SKILL.md"), "# adam-vault\n");
  writeFileSync(
    join(home, ".agents", ".skill-lock.json"),
    JSON.stringify({
      version: 3,
      skills: {
        caveman: { source: "mattpocock/skills", sourceType: "github", sourceUrl: "https://github.com/mattpocock/skills.git", skillPath: "skills/productivity/caveman/SKILL.md", skillFolderHash: "17972a" },
      },
    }),
  );
  const plugins = join(home, ".claude", "plugins");
  mkdirSync(plugins, { recursive: true });
  writeFileSync(
    join(plugins, "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: { "context7@claude-plugins-official": [{ scope: "user", installPath: "/abs/x", version: "unknown", gitCommitSha: "27d2b86" }] },
    }),
  );
  writeFileSync(
    join(plugins, "known_marketplaces.json"),
    JSON.stringify({
      "claude-plugins-official": { source: { source: "git", url: "https://github.com/anthropics/claude-plugins-official.git" }, installLocation: "/abs/m" },
    }),
  );
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: { "volta-gateway": { command: "x", env: { "X-PAT": "secret" } } },
      projects: { "/p": { mcpServers: { local: {} } } },
    }),
  );
  return home;
}

test("readState joins dirs + lock; untracked skill has no lockEntry", () => {
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    const s = readState(paths);
    assert.deepEqual(s.skills.map((x) => x.name), ["adam-vault", "caveman"]);
    assert.ok(s.skills.find((x) => x.name === "caveman")!.lockEntry);
    assert.equal(s.skills.find((x) => x.name === "adam-vault")!.lockEntry, undefined);
    assert.equal(s.plugins.length, 1);
    assert.equal(s.plugins[0]!.marketplace, "claude-plugins-official");
    assert.equal(s.plugins[0]!.version, "unknown");
    assert.equal(s.marketplaces[0]!.sourceKind, "git");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("readMcpServerNames returns names only, both scopes, sorted", () => {
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    const names = readMcpServerNames(paths);
    assert.deepEqual(names, ["local", "volta-gateway"]);
    // never leak values
    assert.ok(!JSON.stringify(names).includes("secret"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("readSkillFiles walks nested dirs, skips volatile files, uses POSIX relative paths", () => {
  const home = seedHome();
  try {
    const dir = join(home, ".agents", "skills", "caveman");
    mkdirSync(join(dir, "references"), { recursive: true });
    writeFileSync(join(dir, "references", "levels.md"), "full\n");
    writeFileSync(join(dir, ".DS_Store"), "junk");

    const files = readSkillFiles(dir);
    assert.deepEqual(files.map((f) => f.path).sort(), ["SKILL.md", "references/levels.md"]);
    // the adapter feeds the pure hasher — both sides must agree
    assert.equal(hashSkillDir(dir), hashFolder(files));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("hashSkillDir is stable, ignores .DS_Store, and moves on a real edit", () => {
  const home = seedHome();
  try {
    const dir = join(home, ".agents", "skills", "caveman");
    const before = hashSkillDir(dir);
    assert.equal(hashSkillDir(dir), before);
    writeFileSync(join(dir, ".DS_Store"), "junk");
    assert.equal(hashSkillDir(dir), before);
    writeFileSync(join(dir, "SKILL.md"), "# caveman (hand-edited)\n");
    assert.notEqual(hashSkillDir(dir), before);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("classifySkillDir keeps accumulating machine state out of the commit", () => {
  assert.equal(classifySkillDir("learned"), "per-machine");
  assert.equal(classifySkillDir("adam-vault"), "shared");
  assert.equal(classifySkillDir("handoff"), "shared");
});

test("readSkillFiles on a missing dir is empty, not a throw", () => {
  assert.deepEqual(readSkillFiles(join(tmpdir(), "agentbase-does-not-exist")), []);
});

test("stageAndSwapSkill writes bytes + resolvable symlink, idempotent", () => {
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    const src = join(home, "src-newskill");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "SKILL.md"), "# newskill\n");

    stageAndSwapSkill("newskill", src, paths);
    const destFile = join(paths.agentsSkills, "newskill", "SKILL.md");
    assert.equal(readFileSync(destFile, "utf8"), "# newskill\n");
    const link = join(paths.claudeSkills, "newskill");
    assert.equal(realpathSync(link), realpathSync(join(paths.agentsSkills, "newskill")));

    // idempotent: second run leaves an identical outcome
    stageAndSwapSkill("newskill", src, paths);
    assert.equal(readFileSync(destFile, "utf8"), "# newskill\n");
    assert.equal(realpathSync(link), realpathSync(join(paths.agentsSkills, "newskill")));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a symlink pointing outside both stores is never repointed", () => {
  // `candidature` on the real store links into an Obsidian vault. Repointing it would take a
  // skill away from its owner, and that is not apply's call. → LOG 2026-07-27
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    const foreign = join(home, "vault", "candidature");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# from the vault\n");
    mkdirSync(paths.claudeSkills, { recursive: true });
    symlinkSync(foreign, join(paths.claudeSkills, "candidature"));

    mkdirSync(join(paths.agentsSkills, "candidature"), { recursive: true });
    writeFileSync(join(paths.agentsSkills, "candidature", "SKILL.md"), "# from the store\n");

    assert.equal(ensureSymlink("candidature", paths), "skipped-foreign");
    assert.equal(
      readFileSync(join(paths.claudeSkills, "candidature", "SKILL.md"), "utf8"),
      "# from the vault\n",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a real dir whose content differs is skipped, not deleted", () => {
  // `humanizer` / `teacher-off` / `teacher-on` are real dirs in ~/.claude/skills whose bytes
  // differ from their store twin. The unguarded version rm -rf'd them.
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    mkdirSync(join(paths.claudeSkills, "humanizer"), { recursive: true });
    writeFileSync(join(paths.claudeSkills, "humanizer", "SKILL.md"), "# the claude copy\n");
    mkdirSync(join(paths.agentsSkills, "humanizer"), { recursive: true });
    writeFileSync(join(paths.agentsSkills, "humanizer", "SKILL.md"), "# the store copy\n");

    assert.equal(ensureSymlink("humanizer", paths), "skipped-divergent");
    assert.equal(
      readFileSync(join(paths.claudeSkills, "humanizer", "SKILL.md"), "utf8"),
      "# the claude copy\n",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a real dir identical to its twin is relinked — pure cleanup", () => {
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    for (const root of [paths.claudeSkills, paths.agentsSkills]) {
      mkdirSync(join(root, "context7-mcp"), { recursive: true });
      writeFileSync(join(root, "context7-mcp", "SKILL.md"), "# same\n");
    }
    assert.equal(ensureSymlink("context7-mcp", paths), "linked");
    assert.equal(
      realpathSync(join(paths.claudeSkills, "context7-mcp")),
      realpathSync(join(paths.agentsSkills, "context7-mcp")),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an already-correct link is reported, not rewritten", () => {
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    const src = join(home, "src-x");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "SKILL.md"), "# x\n");
    assert.equal(stageAndSwapSkill("x", src, paths), "linked");
    assert.equal(ensureSymlink("x", paths), "already");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
