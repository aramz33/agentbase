// The rollback both secret gates depend on. Every case here is a state the worktree can
// actually be in when a run has to undo its own write — the assertions are about the tree,
// never about which git command got it there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { revertToHead, isClean } from "../src/git.js";

/** Overriding nothing but the identity: these repos are local, and never push. */
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "agentbase-test",
  GIT_AUTHOR_EMAIL: "test@agentbase.invalid",
  GIT_COMMITTER_NAME: "agentbase-test",
  GIT_COMMITTER_EMAIL: "test@agentbase.invalid",
};

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: GIT_ENV });
}

/** A repo with one commit: `f` = "committed\n". */
function repoWithCommit(): string {
  const dir = mkdtempSync(join(tmpdir(), "agentbase-git-"));
  git(dir, "init", "-q", "-b", "main", ".");
  writeFileSync(join(dir, "f"), "committed\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "one");
  return dir;
}

test("revertToHead undoes a write that was already staged", async () => {
  const dir = repoWithCommit();
  try {
    writeFileSync(join(dir, "f"), "about to be committed\n");
    git(dir, "add", "-A");

    assert.equal(await revertToHead(dir), true);

    // `checkout -- .` copies the INDEX over the worktree, so it would restore this file to the
    // staged bytes and leave the change standing. HEAD is what "undo my write" means.
    assert.equal(readFileSync(join(dir, "f"), "utf8"), "committed\n");
    assert.equal(await isClean(dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The state a stopped `pull --rebase` leaves behind. `checkout -- .` fails on unmerged paths
// ("error: path 'f' is unmerged"), so the caller reports a rollback that did not happen.
test("revertToHead clears an unmerged index", async () => {
  const dir = repoWithCommit();
  try {
    git(dir, "checkout", "-qb", "other");
    writeFileSync(join(dir, "f"), "theirs\n");
    git(dir, "commit", "-qam", "theirs");
    git(dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "f"), "mine\n");
    git(dir, "commit", "-qam", "mine");
    try {
      git(dir, "merge", "other");
    } catch {
      // conflicting by construction — the merge is the fixture, not the assertion
    }
    assert.match(git(dir, "status", "--porcelain"), /^UU /m, "the fixture must be unmerged");

    assert.equal(await revertToHead(dir), true);
    assert.equal(await isClean(dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an ignored file survives the revert", async () => {
  const dir = repoWithCommit();
  try {
    writeFileSync(join(dir, ".gitignore"), "machine.local.json\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "ignore");
    // per-machine and never synced: undoing a blocked write must not take it with it
    writeFileSync(join(dir, "machine.local.json"), "{}\n");
    writeFileSync(join(dir, "untracked"), "written by the run being undone\n");

    assert.equal(await revertToHead(dir), true);

    assert.equal(existsSync(join(dir, "machine.local.json")), true);
    assert.equal(existsSync(join(dir, "untracked")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
