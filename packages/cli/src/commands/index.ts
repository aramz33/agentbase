import type { Command } from "commander";
import { ExitCode, mutex } from "@agentbase/core";
import { init } from "./init.js";
import { push } from "./push.js";
import { apply } from "./apply.js";
import { sync } from "./sync.js";

/** v1 command surface → wiki/cli-ux.md. Actions land in DAG order. */
const V1_COMMANDS: ReadonlyArray<{
  name: string;
  desc: string;
  options?: ReadonlyArray<[flags: string, desc: string]>;
}> = [
  { name: "status", desc: "drift (device-vs-repo) + fork axis + pending/failed" },
  { name: "doctor", desc: "health checks (frozen list)" },
  { name: "update", desc: "advance pins deliberately" },
];

/** A held mutex is an expected outcome (another session is mid-run), not a crash. */
async function run(fn: () => Promise<number>): Promise<void> {
  try {
    process.exitCode = await fn();
  } catch (e) {
    if (e instanceof mutex.Busy) {
      process.stderr.write(`${e.message}\n`);
      process.exitCode = ExitCode.Conflict;
      return;
    }
    process.stderr.write(`${(e as Error).message}\n`);
    process.exitCode = ExitCode.Error;
  }
}

export function registerCommands(program: Command): void {
  program
    .command("init")
    .description("manual bootstrap: create/clone repo, git auth, record machine state")
    .option("--repo <url>", "the private env repo to use (created via gh when omitted)")
    .option("--name <name>", "repo name when creating via gh", "agent-env")
    .action((opts: { repo?: string; name?: string }) => run(() => init(opts)));

  program
    .command("push")
    .description("build lock + skill bytes, secret gate, commit + push")
    .action(() => run(() => push()));

  // `pull` is the same verb — wiki/cli-ux.md lists them as one row, so it aliases rather
  // than growing a second implementation. `--prune` / `--rev` stay unbuilt on purpose.
  for (const name of ["apply", "pull"]) {
    program
      .command(name)
      .description("reconstruct env from the lock (additive; never removes)")
      .option("--dry-run", "print the plan, mutate nothing")
      .action((opts: { dryRun?: boolean }) => run(() => apply({ dryRun: opts.dryRun })));
  }

  program
    .command("sync")
    .description("resolve what apply refused to decide — pick a side per conflicting skill")
    .option("--newest", "take the more recently modified side everywhere, prompt for nothing")
    .action((opts: { newest?: boolean }) => run(() => sync({ newest: opts.newest })));

  for (const spec of V1_COMMANDS) {
    const cmd = program.command(spec.name).description(spec.desc);
    for (const [flags, desc] of spec.options ?? []) cmd.option(flags, desc);
    cmd.action(() => {
      process.stderr.write(`agentbase ${spec.name}: not yet implemented\n`);
      process.exitCode = ExitCode.Error;
    });
  }
}
