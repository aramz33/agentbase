// Sandbox harness: a throwaway $HOME + a local bare remote. No network, no GitHub.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

export interface Sandbox {
  home: string;
  remote: string;
  cleanup: () => void;
}

/**
 * Overriding HOME also hides ~/.gitconfig, so git would have no identity and every commit
 * would fail. The GIT_* env vars supply one without touching the real machine.
 */
export function gitIdentity(): void {
  process.env.GIT_AUTHOR_NAME = "agentbase-test";
  process.env.GIT_AUTHOR_EMAIL = "test@agentbase.invalid";
  process.env.GIT_COMMITTER_NAME = "agentbase-test";
  process.env.GIT_COMMITTER_EMAIL = "test@agentbase.invalid";
}

export function sandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "agentbase-cli-"));
  const home = join(root, "home");
  const remote = join(root, "remote.git");
  mkdirSync(home, { recursive: true });
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", remote]);

  const prevHome = process.env.HOME;
  process.env.HOME = home;
  gitIdentity();

  return {
    home,
    remote,
    cleanup: () => {
      process.env.HOME = prevHome;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A small but *representative* store: per-machine dir, nested .git, an executable. */
export function seedStore(home: string): void {
  const skills = join(home, ".agents", "skills");

  mkdirSync(join(skills, "caveman"), { recursive: true });
  writeFileSync(join(skills, "caveman", "SKILL.md"), "# caveman\n");

  // per-machine: must never reach the repo
  mkdirSync(join(skills, "learned"), { recursive: true });
  writeFileSync(join(skills, "learned", "notes.md"), "machine-local\n");

  // mirrors `humanizer` on the real store: a skill carrying a nested git repo
  mkdirSync(join(skills, "humanizer", ".git"), { recursive: true });
  writeFileSync(join(skills, "humanizer", ".git", "config"), "[core]\n");
  writeFileSync(join(skills, "humanizer", "SKILL.md"), "# humanizer\n");

  // mirrors the 86 executables in the real store
  mkdirSync(join(skills, "research-lookup", "scripts"), { recursive: true });
  writeFileSync(join(skills, "research-lookup", "SKILL.md"), "# research-lookup\n");
  const script = join(skills, "research-lookup", "scripts", "lookup.py");
  writeFileSync(script, "#!/usr/bin/env python3\nprint('hi')\n");
  chmodSync(script, 0o755);

  writeFileSync(
    join(home, ".agents", ".skill-lock.json"),
    JSON.stringify({
      version: 3,
      skills: {
        caveman: {
          source: "mattpocock/skills",
          sourceType: "github",
          sourceUrl: "https://github.com/mattpocock/skills.git",
          skillPath: "skills/productivity/caveman/SKILL.md",
          skillFolderHash: "not-ours",
        },
      },
    }),
  );

  const plugins = join(home, ".claude", "plugins");
  mkdirSync(plugins, { recursive: true });
  writeFileSync(
    join(plugins, "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "context7@official": [
          { scope: "user", installPath: "/abs/x", version: "unknown", gitCommitSha: "27d2b86" },
        ],
      },
    }),
  );
  writeFileSync(
    join(plugins, "known_marketplaces.json"),
    JSON.stringify({
      official: {
        source: { source: "git", url: "https://example.invalid/official.git" },
        installLocation: "/abs/m",
      },
    }),
  );
}

/**
 * Point the process at a device that already exists. `secondHome` only ever switches one way,
 * so the return leg of a round trip — back to A once B has published — had no way to be
 * written. → round-trip.test.ts
 */
export function useHome(home: string): void {
  process.env.HOME = home;
}

/**
 * A second device against the same remote. Lives beside the first home under the sandbox
 * root, so the original `cleanup()` still removes it.
 */
export function secondHome(sb: Sandbox): string {
  const home = join(dirname(sb.home), "home-b");
  mkdirSync(home, { recursive: true });
  useHome(home);
  return home;
}

/** Files tracked in the remote's committed tree. */
export function remoteFiles(remote: string): string[] {
  return execFileSync("git", ["-C", remote, "ls-tree", "-r", "--name-only", "main"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);
}

/** Mode bits git recorded for a path (100644 / 100755). */
export function remoteMode(remote: string, path: string): string {
  const out = execFileSync("git", ["-C", remote, "ls-tree", "main", "--", path], { encoding: "utf8" });
  return out.split(/\s+/)[0] ?? "";
}

/** Content of a path as the remote actually committed it, not as the clone left it. */
export function remoteFile(remote: string, path: string): string {
  return execFileSync("git", ["-C", remote, "show", `main:${path}`], { encoding: "utf8" });
}

export function remoteCommitCount(remote: string): number {
  const out = execFileSync("git", ["-C", remote, "rev-list", "--count", "main"], { encoding: "utf8" });
  return Number(out.trim());
}

/** The env repo clone this machine works in — where the gate scans and the commit is built. */
export function envRepo(home: string): string {
  return join(home, ".agentbase", "env");
}

/** Empty means the clone matches HEAD: nothing staged, nothing modified, nothing untracked. */
export function worktreeStatus(repoPath: string): string {
  return execFileSync("git", ["-C", repoPath, "status", "--porcelain"], { encoding: "utf8" }).trim();
}

/**
 * One token the scanner actually fires on. Shared rather than retyped: `isLiveSecret` rejects
 * sequential runs, word-only bodies and low entropy, so an invented string quietly makes the
 * gate a no-op and the test asserts nothing.
 */
export const LIVE_TOKEN = "ghp_aB3xY9zQ7mK2pL5vN8rT4wS6dF1gH0jC2eR";

/**
 * A change that reaches the remote from somewhere that is not this machine — the other device
 * in a two-machine race, without standing up a second store for it.
 */
export function commitToRemote(remote: string, path: string, content: string): void {
  const work = mkdtempSync(join(tmpdir(), "agentbase-other-"));
  execFileSync("git", ["clone", "-q", remote, work]);
  mkdirSync(dirname(join(work, path)), { recursive: true });
  writeFileSync(join(work, path), content);
  execFileSync("git", ["-C", work, "add", "-A"]);
  execFileSync("git", ["-C", work, "commit", "-q", "-m", "from another machine"]);
  execFileSync("git", ["-C", work, "push", "-q", "origin", "main"]);
  rmSync(work, { recursive: true, force: true });
}

/** Feeds a picker a fixed script; fails loudly if it asks more than it was told. */
export function answers(...script: string[]): (q: string) => Promise<string> {
  const queue = [...script];
  return async (q: string) => {
    const next = queue.shift();
    assert.notEqual(next, undefined, `picker asked an unscripted question: ${q}`);
    return next as string;
  };
}

const PUSH_ATTEMPTS = "push-attempts";

/**
 * Make the bare remote reject every push while leaving fetch intact — a remote that refuses
 * without diverging, which is what drives the retry loop past its first attempt.
 *
 * The hook also appends a byte per invocation. Asserting the message ("after 3 attempts")
 * would only pin the constant the message interpolates: a loop that broke after one pass
 * prints the same line, and line coverage cannot tell the difference either, because every
 * iteration runs the same lines. The count is the only witness of the iteration.
 */
export function rejectPushes(remote: string): void {
  const hook = join(remote, "hooks", "pre-receive");
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(
    hook,
    `#!/bin/sh\nprintf x >> ${JSON.stringify(join(remote, PUSH_ATTEMPTS))}\n` +
      `echo 'rejected by test hook' >&2\nexit 1\n`,
  );
  chmodSync(hook, 0o755);
}

/** Let the remote accept pushes again — a network that comes back, not a repo that changed. */
export function allowPushes(remote: string): void {
  rmSync(join(remote, "hooks", "pre-receive"), { force: true });
}

/** How many pushes the remote has received since `rejectPushes` was installed. */
export function pushAttempts(remote: string): number {
  const counter = join(remote, PUSH_ATTEMPTS);
  return existsSync(counter) ? readFileSync(counter, "utf8").length : 0;
}

/** Capture what a command wrote to stderr; restores the real stream on the returned call. */
export function captureStderr(): { lines: () => string; restore: () => void } {
  const real = process.stderr.write.bind(process.stderr);
  let buf = "";
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  return {
    lines: () => buf,
    restore: () => {
      process.stderr.write = real;
    },
  };
}

export const quiet = (): void => {};

/** Collects the command's stdout lines so a plan can be asserted on. */
export function recorder(): { lines: string[]; log: (s: string) => void } {
  const lines: string[] = [];
  return { lines, log: (s: string) => lines.push(s) };
}

/**
 * Package-runner stub. Tests must never shell out to the real `claude` CLI: the sandbox only
 * redirects HOME for agentbase's own path resolution, so a child process would install
 * against the developer's actual machine.
 */
export function pkgRecorder() {
  const calls: string[] = [];
  return {
    calls,
    runner: {
      async ensureMarketplace(url: string): Promise<void> {
        calls.push(`mkt ${url}`);
      },
      async installPlugin(id: string): Promise<void> {
        calls.push(`plugin ${id}`);
      },
    },
  };
}

export const noPackages = pkgRecorder().runner;
