import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, symlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ExitCode } from "@agentbase/core";
import { init } from "../src/commands/init.js";
import { push } from "../src/commands/push.js";
import { apply } from "../src/commands/apply.js";
import { doctor } from "../src/commands/doctor.js";
import { sandbox, seedStore, secondHome, quiet, noPackages } from "./helpers.js";

function recorder(): { lines: string[]; log: (s: string) => void; text: string } {
  const lines: string[] = [];
  return {
    lines,
    log: (s: string) => lines.push(s),
    get text() {
      return lines.join("\n");
    },
  };
}

/** The line reporting one check, sign column included. */
function check(lines: readonly string[], name: string): string {
  const line = lines.find((l) => l.includes(` ${name} `) || l.trimEnd().endsWith(` ${name}`));
  assert.ok(line !== undefined, `no line for check "${name}" in:\n${lines.join("\n")}`);
  return line;
}

/** Link a store skill the way `apply` would, so the check has nothing to report about it. */
function link(home: string, name: string): void {
  const links = join(home, ".claude", "skills");
  mkdirSync(links, { recursive: true });
  symlinkSync(join(home, ".agents", "skills", name), join(links, name));
}

function linkAll(home: string): void {
  for (const n of ["caveman", "humanizer", "research-lookup"]) link(home, n);
}

test("an orphan marketplace checkout is reported, trailing space and all", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    linkAll(sb.home);
    // the real machine carries exactly this: a checkout named with a trailing space, absent
    // from known_marketplaces.json
    mkdirSync(join(sb.home, ".claude", "plugins", "marketplaces", "juxt-claude-plugins "), {
      recursive: true,
    });
    mkdirSync(join(sb.home, ".claude", "plugins", "marketplaces", "official"), { recursive: true });

    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Drift);
    assert.match(check(r.lines, "marketplaces"), /^ ! .*1 orphan checkout/);
    // quoted, or the trailing space is invisible to the person reading the report
    assert.ok(r.lines.includes('    "juxt-claude-plugins "'), r.text);
    // the registered one is not an orphan
    assert.equal(r.lines.some((l) => l.includes('"official"')), false, r.text);
  } finally {
    sb.cleanup();
  }
});

test("the two unanswerable checks say unknown and why — never ok", async () => {
  // A health command that green-lights what it never looked at is worse than one that admits
  // the gap. Both of these are blocked on work that does not exist yet.
  const sb = sandbox();
  try {
    seedStore(sb.home);
    const r = recorder();
    doctor({}, r.log);

    const cache = check(r.lines, "skill-cache");
    assert.match(cache, /^ \?/);
    assert.match(cache, /no invalidation signal/);
    assert.doesNotMatch(cache, /\bok\b/);

    const wrapper = check(r.lines, "wrapper-hooks");
    assert.match(wrapper, /^ \?/);
    assert.match(wrapper, /does not ship yet/);
    assert.doesNotMatch(wrapper, /\bok\b/);
  } finally {
    sb.cleanup();
  }
});

test("unknown checks alone do not fail the run", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    linkAll(sb.home);
    // never initialised: fork-hashes and secrets have no repo to read, the store checks pass
    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Clean);
    assert.match(check(r.lines, "fork-hashes"), /^ \?.*no env repo lock/);
    assert.match(check(r.lines, "secrets"), /^ \?.*no env repo metadata/);
  } finally {
    sb.cleanup();
  }
});

test("a dangling link is reported as dangling, not as someone else's", async () => {
  // `ensureSymlink` collapses dangling into skipped-foreign because apply must not repair it.
  // doctor reads the finer state and must keep the two apart. → store.inspectLink
  const sb = sandbox();
  try {
    seedStore(sb.home);
    linkAll(sb.home);
    const links = join(sb.home, ".claude", "skills");
    symlinkSync(join(sb.home, ".agents", "skills", "hugging-science"), join(links, "hugging-science"));

    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Drift);
    assert.match(check(r.lines, "symlinks"), /1 dangling link/);
    assert.ok(
      r.lines.some((l) => l.includes("hugging-science") && l.includes("dangling")),
      r.text,
    );
  } finally {
    sb.cleanup();
  }
});

test("an unlinked store skill is a finding — unless a plugin already surfaces the name", async () => {
  // The Step-0 classification. 8 of the real store's 32 unlinked dirs share a name with a
  // skill of an installed plugin, and Claude Code already offers those as `<plugin>:<name>`.
  //
  // Hedged, because a directory is all the probe has: `verification-loop` ships inside
  // `everything-claude-code` with a frontmatter-less SKILL.md and is never registered, so on
  // the real machine the honest count is 7 of 8. Parsing frontmatter is the installer's
  // contract, not ours. → store.readPluginSkillNames
  const sb = sandbox();
  try {
    seedStore(sb.home);
    link(sb.home, "caveman");

    // `humanizer` arrives through a plugin; `research-lookup` does not
    const installPath = join(sb.home, ".claude", "plugins", "cache", "official", "context7", "1.0.0");
    mkdirSync(join(installPath, "skills", "humanizer"), { recursive: true });
    writeFileSync(join(installPath, "skills", "humanizer", "SKILL.md"), "# from the plugin\n");
    const pluginsJson = join(sb.home, ".claude", "plugins", "installed_plugins.json");
    writeFileSync(
      pluginsJson,
      JSON.stringify({
        version: 2,
        plugins: {
          "context7@official": [
            { scope: "user", installPath, version: "1.0.0", gitCommitSha: "27d2b86" },
          ],
        },
      }),
    );

    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Drift);
    const line = check(r.lines, "symlinks");
    assert.match(line, /1 not linked/);
    assert.match(line, /1 more likely covered by an installed plugin/);
    assert.ok(r.lines.some((l) => l.includes("research-lookup")), r.text);
    assert.equal(r.lines.some((l) => l.startsWith("    humanizer")), false, r.text);
  } finally {
    sb.cleanup();
  }
});

test("the verdict does not depend on which directory doctor was run from", async () => {
  // A malformed plugin entry made the coverage probe read the RELATIVE path "skills", so a
  // cwd carrying `skills/<name>/` credited a plugin that is not installed — an unlinked skill
  // reported as covered and the whole run exiting 0. → store.readPluginSkillNames
  const sb = sandbox();
  const cwd = process.cwd();
  try {
    seedStore(sb.home);
    link(sb.home, "caveman");
    link(sb.home, "humanizer");
    writeFileSync(
      join(sb.home, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: { "broken@official": [{ scope: "user" }] } }),
    );
    mkdirSync(join(sb.home, "elsewhere", "skills", "research-lookup"), { recursive: true });
    process.chdir(join(sb.home, "elsewhere"));

    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Drift);
    assert.match(check(r.lines, "symlinks"), /1 not linked/);
    assert.equal(r.text.includes("covered by an installed plugin"), false, r.text);
  } finally {
    process.chdir(cwd);
    sb.cleanup();
  }
});

test("a stray file where a link belongs is a finding, not a crash", async () => {
  // The setup doctor exists to diagnose used to kill it: the file reaches `inspectLink` from
  // the store side of the union, and hashing it is ENOTDIR. → store.inspectLink
  const sb = sandbox();
  try {
    seedStore(sb.home);
    link(sb.home, "caveman");
    link(sb.home, "humanizer");
    const links = join(sb.home, ".claude", "skills");
    writeFileSync(join(links, "research-lookup"), "a note someone dropped in here\n");

    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Drift);
    assert.ok(r.lines.some((l) => l.startsWith("    research-lookup")), r.text);
  } finally {
    sb.cleanup();
  }
});

test("no half-written file on doctor's read path can take the command down", async () => {
  // The honest statement of what this command is for. Every file below is one you plausibly
  // find truncated on the machine you are diagnosing — and each one was an exit-4 stack over
  // the five checks that would have answered fine. The guard sits in doctor, not in the
  // readers: `push` on a corrupt config must not report the machine uninitialised, and
  // `apply` on a corrupt lock must halt rather than plan from {}.
  const sb = sandbox();
  try {
    seedStore(sb.home);
    linkAll(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    await apply({}, quiet, noPackages); // so the result manifest exists to be broken
    const env = join(sb.home, ".agentbase", "env");

    const files = [
      join(sb.home, ".agentbase", "config.json"),
      join(sb.home, ".agentbase", "result-manifest.json"),
      join(sb.home, ".agents", ".skill-lock.json"),
      join(sb.home, ".claude", "plugins", "installed_plugins.json"),
      join(sb.home, ".claude", "plugins", "known_marketplaces.json"),
      join(env, "agentbase.lock.json"),
      join(env, ".agentbase", "meta.json"),
    ];

    for (const file of files) {
      const intact = readFileSync(file, "utf8");
      writeFileSync(file, intact.slice(0, Math.ceil(intact.length / 2)));
      const r = recorder();

      const code = doctor({}, r.log);
      assert.ok(code === ExitCode.Clean || code === ExitCode.Drift, `${file} exited ${code}`);
      // whichever check lost its input, all six still report
      const reported = r.lines.filter((l) => /^(ok| \?| !) \S/.test(l));
      assert.equal(reported.length, 6, `${file}\n${r.text}`);

      writeFileSync(file, intact);
    }
  } finally {
    sb.cleanup();
  }
});

test("a truncated meta.json costs one unknown check, not the command", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    linkAll(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    writeFileSync(
      join(sb.home, ".agentbase", "env", ".agentbase", "meta.json"),
      '{"schemaVersion": 1, "missingSecrets": [',
    );

    const r = recorder();
    doctor({}, r.log);
    assert.match(check(r.lines, "secrets"), /^ \?.*no env repo metadata/);
  } finally {
    sb.cleanup();
  }
});

test("a truncated known_marketplaces.json costs one check, not the command", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    linkAll(sb.home);
    writeFileSync(join(sb.home, ".claude", "plugins", "known_marketplaces.json"), "{");
    mkdirSync(join(sb.home, ".claude", "plugins", "marketplaces", "official"), { recursive: true });

    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Drift);
    // nothing parses as known, so every checkout on disk reads as an orphan — degraded, alive
    assert.match(check(r.lines, "marketplaces"), /1 orphan checkout/);
  } finally {
    sb.cleanup();
  }
});

test("a real directory where a link belongs is reported and left untouched", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    linkAll(sb.home);
    // mirrors `teacher-on` on the real machine: a real dir shadowing its store twin
    const shadow = join(sb.home, ".claude", "skills", "teacher-on");
    mkdirSync(join(sb.home, ".agents", "skills", "teacher-on"), { recursive: true });
    writeFileSync(join(sb.home, ".agents", "skills", "teacher-on", "SKILL.md"), "# store copy\n");
    mkdirSync(shadow, { recursive: true });
    writeFileSync(join(shadow, "SKILL.md"), "# the copy that diverged\n");

    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Drift);
    const line = check(r.lines, "symlinks");
    assert.match(line, /1 copy that diverged from the store/);
    // a diverged copy is the one finding Claude Code CAN see — the stakes are not its
    assert.doesNotMatch(line, /cannot see those bytes/);
    // diagnosis only — `--fix` is out of scope, so nothing may be rewritten
    assert.equal(readFileSync(join(shadow, "SKILL.md"), "utf8"), "# the copy that diverged\n");
  } finally {
    sb.cleanup();
  }
});

test("the tally counts in prose and pins the stakes to the count they are true of", async () => {
  // "3 copy that diverged from the store — Claude Code cannot see those bytes" said two wrong
  // things at once: the clause was appended after the whole tally, and a diverged copy is
  // precisely what Claude Code CAN see. Ordering here is alphabetical, so `missing` lands
  // mid-line and the clause cannot be mistaken for a trailing one.
  const sb = sandbox();
  try {
    seedStore(sb.home);
    link(sb.home, "research-lookup"); // linked — no finding
    for (const name of ["humanizer", "zz-shadow"]) {
      mkdirSync(join(sb.home, ".agents", "skills", name), { recursive: true });
      writeFileSync(join(sb.home, ".agents", "skills", name, "SKILL.md"), "# store copy\n");
      const shadow = join(sb.home, ".claude", "skills", name);
      mkdirSync(shadow, { recursive: true });
      writeFileSync(join(shadow, "SKILL.md"), "# diverged\n");
    }
    // `caveman` gets no entry at all — the one finding the stakes clause belongs to

    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Drift);
    assert.match(
      check(r.lines, "symlinks"),
      /1 not linked — Claude Code cannot see those bytes · 2 copies that diverged from the store/,
    );
    // each item line is one thing, so item labels stay singular
    assert.ok(r.lines.some((l) => l === "    humanizer  (copy that diverged from the store)"), r.text);
  } finally {
    sb.cleanup();
  }
});

test("per-machine dirs are outside doctor's remit", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    linkAll(sb.home);
    // `learned/` is never synced, so how it is (not) wired is not agentbase's verdict to give
    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Clean);
    assert.equal(r.lines.some((l) => l.includes("learned")), false, r.text);
  } finally {
    sb.cleanup();
  }
});

test("a forked skill is held by the fork-hash check", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    await init({ repo: sb.remote }, quiet);
    await push(quiet);
    const b = secondHome(sb);
    await init({ repo: sb.remote }, quiet);
    await apply({}, quiet, noPackages);
    writeFileSync(join(b, ".agents", "skills", "caveman", "SKILL.md"), "# edited by hand\n");

    const r = recorder();
    assert.equal(doctor({}, r.log), ExitCode.Drift);
    assert.match(check(r.lines, "fork-hashes"), /^ ! .*1 skill diverges.*agentbase sync/);
    assert.ok(r.lines.some((l) => l.includes("caveman") && l.includes("forked")), r.text);
  } finally {
    sb.cleanup();
  }
});

test("--json carries values, not the rendered report in a wrapper", async () => {
  // `items` were pre-formatted lines ("research-lookup  (not linked)") a consumer had to
  // re-parse — and the marketplace one arrived as "\"juxt-claude-plugins \"", where the human
  // quoting corrupts a value JSON already preserves exactly. Formatting is the renderer's.
  const sb = sandbox();
  try {
    seedStore(sb.home);
    link(sb.home, "caveman");
    link(sb.home, "humanizer");
    mkdirSync(join(sb.home, ".claude", "plugins", "marketplaces", "juxt-claude-plugins "), {
      recursive: true,
    });

    const r = recorder();
    doctor({ json: true }, r.log);
    const out = JSON.parse(r.text) as {
      healthy: string;
      checks: Array<{
        name: string;
        items: Array<{ name: string; state?: string }>;
      }>;
    };
    const items = (n: string) => out.checks.find((c) => c.name === n)!.items;

    assert.deepEqual(items("marketplaces"), [{ name: "juxt-claude-plugins " }]);
    assert.deepEqual(items("symlinks"), [{ name: "research-lookup", state: "not linked" }]);
    assert.equal(out.healthy, "warn");
  } finally {
    sb.cleanup();
  }
});

test("--json reports every check, unknowns included", async () => {
  const sb = sandbox();
  try {
    seedStore(sb.home);
    linkAll(sb.home);
    const r = recorder();
    doctor({ json: true }, r.log);

    const out = JSON.parse(r.text) as {
      healthy: string;
      checks: Array<{ name: string; verdict: string }>;
    };
    // Not `true`. Nothing warned, but four of the six checks never looked — and a green tick
    // doctor refuses to give per-check cannot reappear as the summary.
    assert.equal(out.healthy, "unknown");
    // the checklist is frozen — a new entry here is a spec change → wiki/cli-ux.md
    assert.deepEqual(out.checks.map((c) => c.name), [
      "symlinks",
      "marketplaces",
      "fork-hashes",
      "secrets",
      "skill-cache",
      "wrapper-hooks",
    ]);
    assert.deepEqual(
      out.checks.filter((c) => c.verdict === "unknown").map((c) => c.name),
      ["fork-hashes", "secrets", "skill-cache", "wrapper-hooks"],
    );
  } finally {
    sb.cleanup();
  }
});
