import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, aheadBehind, commitAll, push } from "../src/git.js";

/**
 * HOME is not redirected here, so git would otherwise read the developer's ~/.gitconfig for
 * an identity — and have none in CI. These supply one without touching the real machine.
 */
function gitIdentity(): void {
  process.env.GIT_AUTHOR_NAME = "agentbase-test";
  process.env.GIT_AUTHOR_EMAIL = "test@agentbase.invalid";
  process.env.GIT_COMMITTER_NAME = "agentbase-test";
  process.env.GIT_COMMITTER_EMAIL = "test@agentbase.invalid";
}

test("aheadBehind is undefined with no origin ref, and 0/0 once one exists", async () => {
  // The branch `status` renders as "no origin ref — never fetched". Answering 0/0 there would
  // be a claim nothing measured: a clone that never fetched is not in sync, it is unknown.
  // Both halves run here, or "always undefined" would pass the first assertion.
  gitIdentity();
  const root = mkdtempSync(join(tmpdir(), "agentbase-git-"));
  try {
    const dir = join(root, "clone");
    mkdirSync(dir, { recursive: true });
    await git(undefined, "init", "-q", "-b", "main", dir);
    writeFileSync(join(dir, "f"), "x\n");
    assert.equal(await commitAll(dir, "first"), true);

    assert.equal(await aheadBehind(dir), undefined);

    const remote = join(root, "remote.git");
    await git(undefined, "init", "--bare", "-q", "-b", "main", remote);
    await git(dir, "remote", "add", "origin", remote);
    // still undefined: the remote exists, the remote-tracking ref does not
    assert.equal(await aheadBehind(dir), undefined);

    assert.equal((await push(dir)).code, 0);
    assert.deepEqual(await aheadBehind(dir), { ahead: 0, behind: 0 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
