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
