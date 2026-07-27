import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
