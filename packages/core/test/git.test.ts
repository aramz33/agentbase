import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, aheadBehind, commitAll, push } from "../src/git.js";

/**
 * This is the only test in the suite that runs a real `git push`, so it must not inherit the
 * developer's git config — a global `core.hooksPath` with a pre-push hook would fail it on
 * someone else's machine. Redirecting HOME hides ~/.gitconfig, which also removes git's
 * identity; the GIT_* vars supply one.
 */
function isolateGit(home: string): () => void {
  const prev = process.env.HOME;
  process.env.HOME = home;
  process.env.GIT_AUTHOR_NAME = "agentbase-test";
  process.env.GIT_AUTHOR_EMAIL = "test@agentbase.invalid";
  process.env.GIT_COMMITTER_NAME = "agentbase-test";
  process.env.GIT_COMMITTER_EMAIL = "test@agentbase.invalid";
  return () => {
    process.env.HOME = prev;
  };
}

test("aheadBehind is undefined with no origin ref, and 0/0 once one exists", async () => {
  // The branch `status` renders as "no origin ref — never fetched". Answering 0/0 there would
  // be a claim nothing measured: a clone that never fetched is not in sync, it is unknown.
  // Both halves run here, or "always undefined" would pass the first assertion.
  const root = mkdtempSync(join(tmpdir(), "agentbase-git-"));
  const restore = isolateGit(root);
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
    restore();
    rmSync(root, { recursive: true, force: true });
  }
});
