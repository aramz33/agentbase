// I/O seam #2: every git invocation goes through here. `execFile` over stdlib — no git
// library dependency (thin core delegates → ARCHITECTURE Constraints).
// → wiki/sync-and-concurrency.md
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

/**
 * Non-interactive by construction. Without these, a missing credential makes git block on a
 * terminal prompt — which inside a SessionStart hook is an invisible hang, not an error.
 * Failing fast is the whole point: `doctor` can report a broken auth, it cannot report a hang.
 */
const HEADLESS_ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: "ssh -oBatchMode=yes -oStrictHostKeyChecking=accept-new",
  GCM_INTERACTIVE: "never",
} as const;

/** Never throws on a non-zero exit — callers branch on `code`. */
export async function git(cwd: string | undefined, ...args: string[]): Promise<GitResult> {
  try {
    const { stdout, stderr } = await exec("git", args, {
      cwd,
      env: { ...process.env, ...HEADLESS_ENV },
      maxBuffer: 32 * 1024 * 1024,
    });
    return { stdout, stderr, code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number; message?: string };
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? err.message ?? "", code: err.code ?? 1 };
  }
}

export async function clone(url: string, dest: string): Promise<GitResult> {
  return git(undefined, "clone", url, dest);
}

export async function initRepo(dir: string, url: string): Promise<void> {
  await git(undefined, "init", "-q", "-b", "main", dir);
  await git(dir, "remote", "add", "origin", url);
}

/**
 * origin's URL, or undefined when there is no origin. Callers compare it — "has a remote" is
 * not the question worth asking: a clone left over from a previous repo has one, and using it
 * silently sends the next push to the old repo.
 */
export async function remoteUrl(dir: string): Promise<string | undefined> {
  const r = await git(dir, "remote", "get-url", "origin");
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/** True when the repo has no commits yet (fresh `git init`, or an empty remote clone). */
export async function isEmpty(dir: string): Promise<boolean> {
  return (await git(dir, "rev-parse", "HEAD")).code !== 0;
}

export async function head(dir: string): Promise<string> {
  return (await git(dir, "rev-parse", "--short", "HEAD")).stdout.trim();
}

export async function currentBranch(dir: string): Promise<string> {
  const r = await git(dir, "symbolic-ref", "--short", "HEAD");
  return r.code === 0 ? r.stdout.trim() : "main";
}

/**
 * Divergence from `origin/<branch>` — `status`'s pending axis.
 *
 * Local-only on purpose: it reads the remote-tracking ref left by the last fetch/push and
 * never goes to the network. `status` must answer offline and inside a hook, and a fetch here
 * would make a read-only command the slowest one in the surface. `undefined` when there is no
 * tracking ref — the honest answer is "unknown", never 0.
 */
export async function aheadBehind(
  dir: string,
): Promise<{ ahead: number; behind: number } | undefined> {
  const branch = await currentBranch(dir);
  const r = await git(dir, "rev-list", "--left-right", "--count", `HEAD...origin/${branch}`);
  if (r.code !== 0) return undefined;
  const n = r.stdout.trim().split(/\s+/).map(Number);
  if (n.length !== 2 || n.some((v) => !Number.isFinite(v))) return undefined;
  return { ahead: n[0] as number, behind: n[1] as number };
}

/**
 * Stage everything and record a commit, using git's plumbing. Returns false when the tree
 * is unchanged.
 *
 * `commit-tree`, not `commit`: this is the interface git provides to programs that
 * construct commits, and agentbase is one — it snapshots a machine, it does not author
 * work. Nothing is disabled and no user config is touched; a developer's own commits, here
 * and everywhere else, still go through `git commit` and whatever hooks they installed.
 *
 * The porcelain path does not survive this workload. A pre-commit hook is written for a
 * ~10-file commit, while the first sync stages 1568 files; measured against a per-file
 * shell scanner it ran >5 min. Worse, `push` also fires from a SessionEnd hook, where a
 * hook that prompts would block with no TTY to answer it. Common setups (husky,
 * pre-commit, lint-staged, gitleaks) hit the same wall, so a per-machine opt-out would
 * have been the wrong shape of fix. → LOG 2026-07-27
 *
 * ponytail: stages through the repo's own index rather than a temp GIT_INDEX_FILE — this
 * clone belongs to agentbase and no human works in it. Switch to a temp index if `apply`
 * ever leaves a user-meaningful index here.
 */
export async function commitAll(dir: string, message: string): Promise<boolean> {
  const added = await git(dir, "add", "-A");
  if (added.code !== 0) throw new Error(`git add failed: ${added.stderr}`);

  const tree = (await git(dir, "write-tree")).stdout.trim();
  if (!tree) throw new Error("git write-tree produced no tree");

  const firstCommit = await isEmpty(dir);
  if (!firstCommit) {
    // an identical tree means nothing changed — exact, and cheaper than `status --porcelain`
    const headTree = (await git(dir, "rev-parse", "HEAD^{tree}")).stdout.trim();
    if (headTree === tree) return false;
  }

  const args = firstCommit
    ? ["commit-tree", tree, "-m", message]
    : ["commit-tree", tree, "-p", "HEAD", "-m", message];
  const commit = await git(dir, ...args);
  if (commit.code !== 0) throw new Error(`git commit-tree failed: ${commit.stderr}`);

  const sha = commit.stdout.trim();
  const ref = await git(dir, "update-ref", "HEAD", sha);
  if (ref.code !== 0) throw new Error(`git update-ref failed: ${ref.stderr}`);
  return true;
}

export async function pullRebase(dir: string): Promise<GitResult> {
  return git(dir, "pull", "--rebase", "origin", await currentBranch(dir));
}

/** True when the worktree matches HEAD: nothing staged, nothing modified, nothing untracked. */
export async function isClean(dir: string): Promise<boolean> {
  const r = await git(dir, "status", "--porcelain");
  return r.code === 0 && r.stdout.trim() === "";
}

/**
 * Drop the working tree back to HEAD: restore what was overwritten, remove what was added.
 * One owner for the rollback both secret gates need — `push` and `sync` block on the same
 * scan, so they must undo the same way.
 *
 * `reset --hard`, not `checkout -- .`: checkout copies the INDEX over the worktree, so it
 * restores a staged write instead of undoing it, and refuses outright on unmerged paths.
 * HEAD is the state a caller undoing its own write means.
 *
 * `clean` without `-x` on purpose — `machine.local.json` is ignored and per-machine, and
 * blowing it away to undo a blocked write would be a second bug.
 *
 * The verdict comes from the tree, not from two exit codes: a caller that reports "rolled
 * back" is claiming the tree is clean, so that is the question worth asking.
 */
export async function revertToHead(dir: string): Promise<boolean> {
  await git(dir, "reset", "--hard", "HEAD");
  await git(dir, "clean", "-fdq");
  return isClean(dir);
}

/**
 * Undo a `pull --rebase` that stopped: end the rebase, then put the branch back on the tip
 * the fetch just brought in.
 *
 * Aborting alone is not enough. Both halts `pull --ff-only` performs are equally fatal to the
 * caller: an unmerged index, and a branch one commit ahead of origin — and that is the pull
 * `sync` AND the SessionStart `apply` each open with. A clone left either way halts every
 * later session, not just the run that made the mess.
 *
 * Dropping the local commit costs nothing: `push` rebuilds it from this machine's store on the
 * next run, and everything else it carried came from origin in the first place.
 *
 * Exit codes are not consulted — "no rebase in progress" is a legitimate outcome when the pull
 * failed before the rebase started. The tree's own verdict is the answer.
 */
export async function abandonRebase(dir: string): Promise<boolean> {
  await git(dir, "rebase", "--abort");
  // after the abort, never before: mid-rebase HEAD is detached and names no branch
  const branch = await currentBranch(dir);
  await git(dir, "reset", "--hard", `origin/${branch}`);
  return isClean(dir);
}

/**
 * The apply-side pull. `--ff-only` is the halt condition, not a preference: a diverged remote
 * means two machines wrote, and resolving that is interactive work (`agentbase sync`), never
 * something the SessionStart hook decides on its own. Non-zero here → halt, write nothing.
 * → wiki/sync-and-concurrency.md
 */
export async function pullFfOnly(dir: string): Promise<GitResult> {
  return git(dir, "pull", "--ff-only", "origin", await currentBranch(dir));
}

export async function push(dir: string): Promise<GitResult> {
  return git(dir, "push", "origin", await currentBranch(dir));
}

/**
 * Prove push works without writing anything. This is the `init` auth check — a repo that
 * clones fine over https can still be unpushable, and finding that out at the first real
 * push (inside a hook) is exactly the failure mode bootstrap is meant to prevent.
 */
export async function canPushHeadless(dir: string): Promise<GitResult> {
  return git(dir, "push", "--dry-run", "origin", await currentBranch(dir));
}
