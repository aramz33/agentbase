// `doctor` — read-only diagnosis. Earns its place because the hook path fails silently.
// The checklist is FROZEN (→ wiki/cli-ux.md); adding a check is a spec change, not a patch.
//
// Two of the six cannot be answered yet. They report `unknown` with the reason rather than
// `ok`: a health command that green-lights what it never looked at is worse than one that
// admits the gap. `--fix` is deliberately not here — diagnosis first.
import {
  ExitCode,
  resolveStorePaths,
  store,
  lockfile,
  forkHashing,
  repo,
  config,
  manifest,
  type LinkState,
} from "@agentbase/core";

export interface DoctorOptions {
  json?: boolean;
}

type Verdict = "ok" | "warn" | "unknown";

/**
 * One finding, as a value. Pre-formatted lines forced a `--json` consumer to re-parse what the
 * renderer had just composed — and quoting a marketplace name for human eyes corrupted a
 * string JSON already carries exactly, trailing space and all.
 */
interface Item {
  name: string;
  state?: string;
}

interface Check {
  name: string;
  verdict: Verdict;
  detail: string;
  items: Item[];
}

/**
 * No mutex and no hard failure when the machine is uninitialised: `doctor` is what you run
 * when the setup is broken, so the checks that need the env repo degrade to `unknown` and the
 * store-side checks still run.
 */
export function doctor(opts: DoctorOptions = {}, log = console.log): number {
  const paths = resolveStorePaths();
  const checks = [
    guard("symlinks", () => symlinks(paths)),
    guard("marketplaces", () => marketplaces(paths)),
    guard("fork-hashes", () => forkHashes(paths)),
    guard("secrets", () => secrets(paths)),
    {
      name: "skill-cache",
      verdict: "unknown" as const,
      detail: "no invalidation signal to read — the staleness spike is unanswered",
      items: [],
    },
    {
      name: "wrapper-hooks",
      verdict: "unknown" as const,
      detail: "nothing to detect — the wrapper plugin does not ship yet",
      items: [],
    },
  ];

  // The worst verdict on the board, on the same three-way scale as the checks themselves. It
  // was a boolean computed as "nothing warned", which reported an uninitialised machine as
  // healthy off four checks that never looked — the green tick doctor refuses to give
  // anywhere else, reappearing in the summary.
  const healthy: Verdict = checks.some((c) => c.verdict === "warn")
    ? "warn"
    : checks.some((c) => c.verdict === "unknown")
      ? "unknown"
      : "ok";

  if (opts.json) {
    log(JSON.stringify({ healthy, checks }, null, 2));
  } else {
    const width = Math.max(...checks.map((c) => c.name.length));
    for (const c of checks) {
      log(`${SIGN[c.verdict]} ${c.name.padEnd(width)}  ${c.detail}`);
      for (const i of c.items) log(`    ${showName(i.name)}${i.state ? `  (${i.state})` : ""}`);
    }
  }

  return healthy === "warn" ? ExitCode.Drift : ExitCode.Clean;
}

const SIGN: Record<Verdict, string> = { ok: "ok", warn: " !", unknown: " ?" };

/**
 * The header's promise, made structural: no single check can take the command down. A
 * half-written `config.json`, `.skill-lock.json`, result-manifest or env-repo lock is exactly
 * the state you run `doctor` in, and one check saying what it could not read beats an exit-4
 * stack over the five that would have answered fine.
 *
 * Deliberately here and not pushed down into the readers, which stay loud everywhere else:
 * `push` on a corrupt config must not report the machine uninitialised, and `apply` on a
 * corrupt lock must halt rather than plan from an empty one.
 */
function guard(name: string, run: () => Check): Check {
  try {
    return run();
  } catch (e) {
    return {
      name,
      verdict: "unknown",
      detail: `could not be read on this machine — ${(e as Error).message}`,
      items: [],
    };
  }
}

/**
 * Quoted only when the bare name would lie. The real machine carries a marketplace checkout
 * called `"juxt-claude-plugins "` — printed unquoted, the reader cannot see what is wrong
 * with it.
 */
const showName = (n: string): string => (n === n.trim() ? n : JSON.stringify(n));

/**
 * Symlink integrity over the union of both layers — the store side finds skills Claude Code
 * cannot see, the link side finds entries pointing at nothing.
 *
 * `missing` is split in two, and that split is the whole point: on the real store 32 skills
 * carry no `~/.claude/skills` entry, but 8 of those names are also shipped by an installed
 * plugin and are therefore already reachable as `<plugin>:<name>`. Reporting all 32 as broken
 * would bury the 24 that genuinely are. → LOG 2026-07-27
 */
function symlinks(paths: ReturnType<typeof resolveStorePaths>): Check {
  const storeNames = new Set(store.readSkills(paths).map((s) => s.name));
  const fromPlugins = store.readPluginSkillNames(paths);
  const names = [...new Set([...storeNames, ...store.readClaudeSkillNames(paths)])].sort();

  const found: Array<[Reported, string]> = [];
  let covered = 0;
  for (const name of names) {
    // `learned/` and friends are per-machine by design — agentbase never syncs them, so how
    // they are wired is not its verdict to give. → store.classifySkillDir
    if (store.classifySkillDir(name) !== "shared") continue;

    const state = store.inspectLink(name, paths);
    if (state === "ok") continue;
    // Broken is broken, whoever put it there.
    if (state === "dangling") {
      found.push([state, name]);
      continue;
    }
    // Anything else in the link layer with no store twin is native Claude Code config
    // (`context7-mcp`, `teacher-on`, the `candidature` link into an Obsidian vault). Reporting
    // it would make doctor complain about skills agentbase does not manage.
    if (!storeNames.has(name)) continue;
    if (state === "missing" && fromPlugins.has(name)) {
      covered++;
      continue;
    }
    found.push([state, name]);
  }

  // "likely", not "covered": directory presence is the whole probe. `verification-loop` ships
  // inside `everything-claude-code` with no frontmatter in its SKILL.md, so Claude Code never
  // registers it — the real machine's 8 are 7. Parsing frontmatter to tell them apart is the
  // installer's contract, not doctor's. → store.readPluginSkillNames
  const note = covered > 0 ? ` (${covered} more likely covered by an installed plugin)` : "";
  if (found.length === 0) {
    return { name: "symlinks", verdict: "ok", detail: `every store skill is linked${note}`, items: [] };
  }
  const counts = new Map<Reported, number>();
  for (const [state] of found) counts.set(state, (counts.get(state) ?? 0) + 1);
  const tally = [...counts].map(([state, n]) => {
    // On the count it is true of, and once — a diverged copy is exactly what Claude Code CAN
    // see, and repeating the clause down 24 item lines is noise the real store would produce.
    const stakes = state === "missing" ? " — Claude Code cannot see those bytes" : "";
    return `${n} ${LABEL[state][n === 1 ? 0 : 1]}${stakes}`;
  });
  return {
    name: "symlinks",
    verdict: "warn",
    detail: tally.join(" · ") + note,
    // one item is one thing, so the item line always takes the singular
    items: found.map(([state, name]) => ({ name, state: LABEL[state][0] })),
  };
}

/** `ok` never reaches a label — it is the state the loop above skips. */
type Reported = Exclude<LinkState, "ok">;

/**
 * Terse: every label is printed once per finding AND once in the summary tally — which reads
 * as prose, and "2 copy that diverged" is not prose.
 */
const LABEL: Record<Reported, readonly [one: string, many: string]> = {
  missing: ["not linked", "not linked"],
  dangling: ["dangling link", "dangling links"],
  stale: ["link points at the wrong skill", "links point at the wrong skill"],
  foreign: ["owned by something else", "owned by something else"],
  divergent: ["copy that diverged from the store", "copies that diverged from the store"],
  copy: ["copy where a link belongs", "copies where a link belongs"],
};

/**
 * Checkouts under `plugins/marketplaces/` with no entry in `known_marketplaces.json`. The
 * real machine carries one: `"juxt-claude-plugins "`, with a trailing space — which is also
 * why the names are quoted in the output.
 */
function marketplaces(paths: ReturnType<typeof resolveStorePaths>): Check {
  const known = new Set(store.readMarketplaces(paths).map((m) => m.name));
  const orphans = store.readMarketplaceDirs(paths).filter((d) => !known.has(d));
  return orphans.length === 0
    ? { name: "marketplaces", verdict: "ok", detail: "no orphan checkouts", items: [] }
    : {
        name: "marketplaces",
        verdict: "warn",
        detail: `${orphans.length} orphan checkout${orphans.length === 1 ? "" : "s"} — on disk, unknown to Claude Code`,
        items: orphans.map((name) => ({ name })),
      };
}

/** The fork-guard's held set: what `apply` will refuse to write until `sync` picks a side. */
function forkHashes(paths: ReturnType<typeof resolveStorePaths>): Check {
  const repoPath = config.read(paths)?.repoPath;
  const raw = repoPath !== undefined ? repo.readLock(repoPath) : undefined;
  if (!raw) {
    return {
      name: "fork-hashes",
      verdict: "unknown",
      detail: "no env repo lock on this machine — nothing to compare against",
      items: [],
    };
  }
  const baselines = manifest.baselines(paths);
  const dirs = new Map(store.readSkills(paths).map((s) => [s.name, s.dir]));
  const held: Item[] = [];
  for (const ref of lockfile.parse(raw).skills) {
    const dir = dirs.get(ref.name);
    if (dir === undefined) continue;
    const state = forkHashing.forkState({
      ref,
      diskHash: store.hashSkillDir(dir),
      lastAppliedHash: baselines[ref.name],
    });
    if (state !== "pristine") held.push({ name: ref.name, state });
  }
  return held.length === 0
    ? { name: "fork-hashes", verdict: "ok", detail: "every synced skill matches its baseline", items: [] }
    : {
        name: "fork-hashes",
        verdict: "warn",
        detail: `${held.length} skill${held.length === 1 ? " diverges" : "s diverge"} from its baseline — run: agentbase sync`,
        items: held,
      };
}

/** Values the overlay stripped before committing; each one has to be re-entered by hand here. */
function secrets(paths: ReturnType<typeof resolveStorePaths>): Check {
  const repoPath = config.read(paths)?.repoPath;
  const meta = repoPath !== undefined ? repo.readMeta(repoPath) : undefined;
  if (!meta) {
    return {
      name: "secrets",
      verdict: "unknown",
      detail: "no env repo metadata on this machine — checklist unavailable",
      items: [],
    };
  }
  return meta.missingSecrets.length === 0
    ? { name: "secrets", verdict: "ok", detail: "nothing to re-enter", items: [] }
    : {
        name: "secrets",
        verdict: "warn",
        detail: `${meta.missingSecrets.length} value${meta.missingSecrets.length === 1 ? "" : "s"} must be re-entered on this machine`,
        items: meta.missingSecrets.map((name) => ({ name })),
      };
}
