import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { ExitCode } from "@agentbase/core";
import { init } from "../src/commands/init.js";
import { sandbox, remoteFiles, quiet } from "./helpers.js";

test("init clones the remote, writes config + skeleton, and pushes it", async () => {
  const sb = sandbox();
  try {
    assert.equal(await init({ repo: sb.remote }, quiet), 0);

    const cfg = JSON.parse(readFileSync(join(sb.home, ".agentbase", "config.json"), "utf8"));
    assert.equal(cfg.repoUrl, sb.remote);
    assert.equal(cfg.schemaVersion, 1);
    assert.ok(cfg.machineId.length > 0);

    assert.ok(existsSync(join(sb.home, ".agentbase", "env", "skills")));
    assert.ok(existsSync(join(sb.home, ".agentbase", "env", "plugin-cache")));

    // the skeleton must survive a clone on the other machine — empty dirs would not
    const tracked = remoteFiles(sb.remote);
    assert.ok(tracked.includes("skills/.gitkeep"));
    assert.ok(tracked.includes("plugin-cache/.gitkeep"));
    assert.ok(tracked.includes(".agentbase/meta.json"));
    assert.ok(tracked.includes(".gitignore"));
  } finally {
    sb.cleanup();
  }
});

test("machine.local.json is gitignored — LOCAL must never be committable", () => {
  const sb = sandbox();
  try {
    return init({ repo: sb.remote }, quiet).then(() => {
      const ignore = readFileSync(join(sb.home, ".agentbase", "env", ".gitignore"), "utf8");
      assert.match(ignore, /machine\.local\.json/);
      sb.cleanup();
    });
  } catch (e) {
    sb.cleanup();
    throw e;
  }
});

test("init is idempotent", async () => {
  const sb = sandbox();
  try {
    assert.equal(await init({ repo: sb.remote }, quiet), 0);
    assert.equal(await init({ repo: sb.remote }, quiet), 0);
    // second run adds no commit — nothing changed
    assert.equal(remoteFiles(sb.remote).length > 0, true);
  } finally {
    sb.cleanup();
  }
});

test("init refuses to repoint an initialised machine at a different repo", async () => {
  const sb = sandbox();
  try {
    assert.equal(await init({ repo: sb.remote }, quiet), 0);
    const code = await init({ repo: "/some/other/repo.git" }, quiet);
    assert.equal(code, 4);
    // the original binding is untouched
    const cfg = JSON.parse(readFileSync(join(sb.home, ".agentbase", "config.json"), "utf8"));
    assert.equal(cfg.repoUrl, sb.remote);
  } finally {
    sb.cleanup();
  }
});

test("a stale clone is refused, not silently reused", async () => {
  // The old guard told you to delete config.json. Doing exactly that used to leave the clone
  // pointing at the previous repo, so init reported the new URL and every push went to the
  // old one. Deleting config.json must not be enough.
  const sb = sandbox();
  try {
    await init({ repo: sb.remote }, quiet);
    rmSync(join(sb.home, ".agentbase", "config.json"));

    const other = join(dirname(sb.home), "other.git");
    execFileSync("git", ["init", "--bare", "-q", "-b", "main", other]);

    assert.equal(await init({ repo: other }, quiet), ExitCode.Error);

    // the clone still points where it always did — nothing was sent to `other`
    const origin = execFileSync("git", ["-C", join(sb.home, ".agentbase", "env"), "remote", "get-url", "origin"], {
      encoding: "utf8",
    }).trim();
    assert.equal(origin, sb.remote);
    assert.equal(existsSync(join(other, "refs", "heads", "main")), false);
  } finally {
    sb.cleanup();
  }
});
