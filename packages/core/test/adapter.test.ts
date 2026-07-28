import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  realpathSync,
  readlinkSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveStorePaths } from "../src/store/paths.js";
import {
  readState,
  readSkills,
  readPlugins,
  readMarketplaces,
  readPluginSkillNames,
  readMcpServerNames,
  stageAndSwapSkill,
  readSkillFiles,
  hashSkillDir,
  classifySkillDir,
  ensureSymlink,
  inspectLink,
  readDestination,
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

test("a dangling link is left standing, never silently repaired", () => {
  // apply only reaches `ensureSymlink` for a skill it has just written, so the target it wants
  // exists — a link to nothing sitting at that name is someone else's artifact, and adopting
  // the name would hide whatever went wrong. `doctor` reports it apart from `foreign`.
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    mkdirSync(paths.claudeSkills, { recursive: true });
    const link = join(paths.claudeSkills, "caveman");
    symlinkSync(join(paths.agentsSkills, "never-installed"), link);

    assert.equal(inspectLink("caveman", paths), "dangling");
    assert.equal(ensureSymlink("caveman", paths), "skipped-foreign");
    // still broken, still pointing where it did — nothing was adopted or repointed
    assert.equal(readlinkSync(link), join(paths.agentsSkills, "never-installed"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a stale link is repointed, and the skill it pointed at survives", () => {
  // A link INTO a store we manage, but at the wrong skill: ours to fix, unlike `foreign`.
  // The repair unlinks — it must never follow the link and take the tree behind it.
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    mkdirSync(paths.claudeSkills, { recursive: true });
    const link = join(paths.claudeSkills, "caveman");
    symlinkSync(join(paths.agentsSkills, "adam-vault"), link);

    assert.equal(inspectLink("caveman", paths), "stale");
    assert.equal(ensureSymlink("caveman", paths), "linked");
    assert.equal(realpathSync(link), realpathSync(join(paths.agentsSkills, "caveman")));
    assert.equal(
      readFileSync(join(paths.agentsSkills, "adam-vault", "SKILL.md"), "utf8"),
      "# adam-vault\n",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a plugin entry with no installPath never credits the working directory", () => {
  // `readPlugins` tolerates a missing field, so `join("", "skills")` is the RELATIVE path
  // "skills" — resolved against process.cwd(). Run from a repo that happens to carry
  // `skills/<name>/`, doctor read an unlinked skill as plugin-covered and printed ok.
  const home = seedHome();
  const cwd = process.cwd();
  try {
    const paths = resolveStorePaths({ HOME: home });
    writeFileSync(
      paths.installedPlugins,
      JSON.stringify({ version: 2, plugins: { "broken@official": [{ scope: "user" }] } }),
    );
    mkdirSync(join(home, "elsewhere", "skills", "caveman"), { recursive: true });
    process.chdir(join(home, "elsewhere"));

    assert.deepEqual([...readPluginSkillNames(paths)], []);
  } finally {
    process.chdir(cwd);
    rmSync(home, { recursive: true, force: true });
  }
});

test("a plain file squatting a skill name is classified, never hashed", () => {
  // `readdir` on a file is ENOTDIR. That threw out of `hashSkillDir` and took `doctor` — the
  // command you run on exactly this mess — down with a stack trace. → LinkState "foreign"
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    mkdirSync(paths.claudeSkills, { recursive: true });
    writeFileSync(join(paths.claudeSkills, "caveman"), "a stray note, not a skill\n");

    assert.equal(inspectLink("caveman", paths), "foreign");
    // and the write layer leaves someone else's file exactly where it is
    assert.equal(ensureSymlink("caveman", paths), "skipped-foreign");
    assert.equal(
      readFileSync(join(paths.claudeSkills, "caveman"), "utf8"),
      "a stray note, not a skill\n",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a store twin that is a file, not a dir, is classified too", () => {
  // The mirror image, reachable from the link side of doctor's union: a real dir under
  // ~/.claude/skills whose ~/.agents twin is a stray file.
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    mkdirSync(join(paths.claudeSkills, "notes"), { recursive: true });
    writeFileSync(join(paths.claudeSkills, "notes", "SKILL.md"), "# notes\n");
    writeFileSync(join(paths.agentsSkills, "notes"), "not a skill dir\n");

    assert.equal(inspectLink("notes", paths), "divergent");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a truncated plugins or marketplaces file degrades to empty, never a throw", () => {
  // Half-written JSON is precisely the state someone runs `doctor` in; one degraded check
  // beats a dead command.
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    writeFileSync(paths.installedPlugins, '{"version": 2, "plugins": {');
    writeFileSync(paths.knownMarketplaces, "{");

    assert.deepEqual(readPlugins(paths), []);
    assert.deepEqual(readMarketplaces(paths), []);
    assert.deepEqual([...readPluginSkillNames(paths)], []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a truncated skill-lock still throws — silence there would corrupt a push", () => {
  // The deliberate asymmetry. `build` maps a skill with no lock entry to `originClass:
  // "authored"` and drops its sourceUrl, and `mergeUnion` lets local win — so swallowing this
  // read would commit a lock that erases every skill's provenance. Loud is the only safe side.
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    writeFileSync(paths.skillLock, '{"version": 3, "skills": {');
    assert.throws(() => readSkills(paths));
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

test("readDestination sees a symlinked store entry that readSkills filters out", () => {
  // The divergence this function exists to end: `readSkills` filters on `isDirectory()`, which
  // a symlink answers false to, so `status` (which planned off that list) and `apply` (which
  // asked `existsSync`) produced different plans for the same store. Presence is presence.
  const home = seedHome();
  try {
    const paths = resolveStorePaths({ HOME: home });
    const real = join(home, "elsewhere", "linked");
    mkdirSync(real, { recursive: true });
    writeFileSync(join(real, "SKILL.md"), "# linked\n");
    symlinkSync(real, join(paths.agentsSkills, "linked"), "dir");

    assert.equal(
      readSkills(paths).some((s) => s.name === "linked"),
      false,
      "precondition: readSkills is the reader that cannot see it",
    );

    const dest = readDestination(paths, [{ name: "linked", originClass: "authored" }], {});
    assert.equal(dest.get("linked")?.diskHash, hashSkillDir(real));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
