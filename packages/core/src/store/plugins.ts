// Plugin + marketplace replay (I/O): shell out to the `claude` CLI, which owns the install
// layout. The planning half is pure and lives in apply-plan.ts. → wiki/store-adapters.md
//
// Replay is BY NAME, never by sha. Measured 2026-07-27: `claude plugin install` takes only
// `<plugin>` / `--scope` / `--config`, and `marketplace add` only `<source>` / `--scope` /
// `--sparse`. Neither accepts a commit, so the lock's `gitCommitSha` is a record of what was
// installed, not an installable coordinate. A machine therefore lands on whatever its
// marketplace currently serves. → LOG 2026-07-27
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** A wedged install must not take the whole apply with it. */
const TIMEOUT_MS = 120_000;

const OPTS = {
  timeout: TIMEOUT_MS,
  // never sit on a credential prompt inside a non-interactive reconcile
  env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
} as const;

async function claude(args: string[]): Promise<void> {
  try {
    await run("claude", args, OPTS);
  } catch (e) {
    const err = e as { stderr?: string; message: string; code?: string };
    if (err.code === "ENOENT") throw new Error("`claude` is not on PATH — install Claude Code first");
    throw new Error((err.stderr?.trim() || err.message).split("\n").slice(0, 3).join(" · "));
  }
}

/**
 * Add a marketplace by URL. The resulting NAME comes from the marketplace's own manifest, not
 * from the URL — `forrestchang/andrej-karpathy-skills` registers as `karpathy-skills`, and
 * `thedotmack/claude-mem` as `thedotmack`. That is why the caller verifies the expected name
 * appeared afterwards instead of deriving it here.
 */
export async function ensureMarketplace(fetchUrl: string): Promise<void> {
  await claude(["plugin", "marketplace", "add", fetchUrl]);
}

/** `id` is `name@marketplace` — the form the CLI documents for disambiguation. */
export async function installPlugin(id: string): Promise<void> {
  await claude(["plugin", "install", id]);
}
