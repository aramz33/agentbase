// `init` — manual bootstrap: connect/create the private env repo, prove headless git auth,
// record per-machine state. → wiki/bootstrap.md
//
// Seeding is NOT done here: `push` owns lock + bytes + gate, and duplicating it would give
// that write path two owners. init points at it instead.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { ExitCode, resolveStorePaths, git, repo, config, mutex } from "@agentbase/core";

const exec = promisify(execFile);

export interface InitOptions {
  repo?: string;
  name?: string;
}

/** `gh repo create` is only reachable when gh exists AND is already authenticated. */
async function ghAvailable(): Promise<boolean> {
  try {
    await exec("gh", ["auth", "status"]);
    return true;
  } catch {
    return false;
  }
}

async function ghCreate(name: string): Promise<string> {
  await exec("gh", ["repo", "create", name, "--private", "--clone=false"]);
  const { stdout } = await exec("gh", ["repo", "view", name, "--json", "sshUrl", "-q", ".sshUrl"]);
  return stdout.trim();
}

export async function init(opts: InitOptions, log = console.log): Promise<number> {
  const paths = resolveStorePaths();

  return mutex.withLock(paths.mutexPath, async () => {
    const existing = config.read(paths);

    // Never silently repoint a machine at a different repo — that would orphan its history.
    if (existing && opts.repo && existing.repoUrl !== opts.repo) {
      process.stderr.write(
        `already initialised against ${existing.repoUrl}\n` +
          `refusing to repoint to ${opts.repo}\n` +
          `remove ${paths.agentbaseHome} first if that is really what you want\n`,
      );
      return ExitCode.Error;
    }

    let url = opts.repo ?? existing?.repoUrl;
    if (!url) {
      const name = opts.name ?? "agent-env";
      if (!(await ghAvailable())) {
        process.stderr.write(
          "no --repo given and gh is unavailable or not authenticated.\n" +
            `create a private repo, then: agentbase init --repo <url>\n` +
            `  (or run: gh auth login && agentbase init)\n`,
        );
        return ExitCode.Error;
      }
      log(`creating private repo ${name} via gh…`);
      url = await ghCreate(name);
    }

    // 1. get the clone in place
    if (!existsSync(paths.envRepo)) {
      const cloned = await git.clone(url, paths.envRepo);
      if (cloned.code !== 0) {
        // an empty remote can't be cloned meaningfully — start local and point at it
        rmSync(paths.envRepo, { recursive: true, force: true });
        await git.initRepo(paths.envRepo, url);
      }
    } else {
      // The clone must point where the config says. Checking only that SOME origin exists
      // lets a leftover clone survive a repoint: init would report the new URL while every
      // later push went to the old repo, silently.
      //
      // ponytail: string compare. Equivalent spellings of one repo (ssh vs https, trailing
      // .git) read as different and refuse — recoverable, and the safe direction to be wrong.
      const origin = await git.remoteUrl(paths.envRepo);
      if (origin !== url) {
        process.stderr.write(
          `${paths.envRepo} points at ${origin ?? "no origin"}, not ${url}\n` +
            `pushing from a stale clone would send your config to the wrong repo.\n` +
            `remove ${paths.agentbaseHome} and run init again\n`,
        );
        return ExitCode.Error;
      }
    }
    log(`repo    ${paths.envRepo} -> ${url}`);

    // 2. skeleton + first commit, so a later `pull --rebase` has a branch to stand on
    repo.ensureSkeleton(paths.envRepo);
    const seeded = await git.commitAll(paths.envRepo, "chore: agentbase skeleton");

    // 3. prove push works headlessly BEFORE anything depends on it
    const auth = await git.canPushHeadless(paths.envRepo);
    if (auth.code !== 0) {
      process.stderr.write(
        `headless git auth failed — hooks would hang or fail silently:\n${auth.stderr.trim()}\n\n` +
          `fix with one of: gh auth login · an ssh deploy key · a PAT in a credential helper\n`,
      );
      return ExitCode.Error;
    }
    log("auth    headless push OK");

    if (seeded) {
      const pushed = await git.push(paths.envRepo);
      if (pushed.code !== 0) {
        process.stderr.write(`push of the skeleton failed:\n${pushed.stderr.trim()}\n`);
        return ExitCode.Error;
      }
    }

    // 4. per-machine state
    config.write(paths, {
      schemaVersion: 1,
      repoUrl: url,
      repoPath: paths.envRepo,
      machineId: existing?.machineId ?? config.defaultMachineId(),
    });
    log(`state   ${paths.agentbaseConfig}`);
    log(`skel    ${repo.SKILLS_DIR}/  ${repo.PLUGIN_CACHE_DIR}/  ${repo.LOCK_FILE}`);

    log("");
    log("  next -> agentbase push");
    log("  note: wrapper not installed — automation is off until the hooks unit lands");
    return ExitCode.Clean;
  });
}

/** Derive a repo name from a URL, for messages. */
export function repoName(url: string): string {
  return basename(url).replace(/\.git$/, "");
}
