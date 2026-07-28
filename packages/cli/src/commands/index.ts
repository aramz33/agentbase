import type { Command } from "commander";
import { ExitCode, mutex } from "@agentbase/core";
import { init } from "./init.js";
import { push } from "./push.js";
import { apply } from "./apply.js";
import { sync } from "./sync.js";
import { status } from "./status.js";
import { doctor } from "./doctor.js";

/**
 * v1 command surface → wiki/cli-ux.md. Actions land in DAG order.
 *
 * `update` alone stays a stub: its spec was invalidated on 2026-07-27 (no pin exists for it
 * to advance), and the re-spec — update SKILLS, not plugins — is deferred. Do not implement
 * it from the old page. → wiki/cli-ux.md
 */
const V1_COMMANDS: ReadonlyArray<{
  name: string;
  desc: string;
  options?: ReadonlyArray<[flags: string, desc: string]>;
}> = [{ name: "update", desc: "advance pins deliberately" }];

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
  // Global flags live here, beside the code that reads them → wiki/cli-ux.md. `--verbose` was
  // declared here and read by nothing in either package: a flag that advertises an output
  // mode the CLI does not have. Re-add it with the code that honours it.
  program.option("--json", "machine-readable output");

  program
    .command("init")
    .description("manual bootstrap: create/clone repo, git auth, record machine state")
    .option("--repo <url>", "the private env repo to use (created via gh when omitted)")
    .option("--name <name>", "repo name when creating via gh", "agent-env")
    .action((opts: { repo?: string; name?: string }) => run(() => init(opts)));

  program
    .command("push")
    .description("build lock + skill bytes, secret gate, commit + push")
    .option("--prune", "publish this machine's deletions — removes them everywhere")
    .option("--confirm <machine>", "this machine's name, the scripted form of the typed confirm")
    .action((opts: { prune?: boolean; confirm?: string }) =>
      run(() => push(console.log, { prune: opts.prune, confirm: opts.confirm })),
    );

  // `pull` is the same verb — wiki/cli-ux.md lists them as one row, so it aliases rather
  // than growing a second implementation. `--rev` stays unbuilt on purpose.
  for (const name of ["apply", "pull"]) {
    program
      .command(name)
      .description("reconstruct env from the lock (additive unless --prune)")
      .option("--dry-run", "print the plan, mutate nothing")
      .option("--prune", "carry out the lock's pending deletions here — the only destructive path")
      .option("--confirm <machine>", "this machine's name, the scripted form of the typed confirm")
      .action((opts: { dryRun?: boolean; prune?: boolean; confirm?: string }) =>
        run(() => apply({ dryRun: opts.dryRun, prune: opts.prune, confirm: opts.confirm })),
      );
  }

  program
    .command("sync")
    .description("resolve what apply refused to decide — pick a side per conflicting skill")
    .option("--newest", "take the more recently modified side everywhere, prompt for nothing")
    .action((opts: { newest?: boolean }) => run(() => sync({ newest: opts.newest })));

  // `--json` is read off the PROGRAM, not redeclared here. Commander resolves a flag against
  // the parent first, so a subcommand copy is silently shadowed and never fires — while the
  // parent's own declaration already matches in either position (`--json status` / `status
  // --json`). One declaration, which is what wiki/cli-ux.md calls it: a global flag.
  const json = (): boolean => program.opts().json === true;

  program
    .command("status")
    .description("drift (device-vs-repo) + fork axis + pending/failed")
    .action(() => run(() => status({ json: json() })));

  program
    .command("doctor")
    .description("health checks (frozen list); read-only — no --fix")
    .action(() => run(async () => doctor({ json: json() })));

  for (const spec of V1_COMMANDS) {
    const cmd = program.command(spec.name).description(spec.desc);
    for (const [flags, desc] of spec.options ?? []) cmd.option(flags, desc);
    cmd.action(() => {
      process.stderr.write(`agentbase ${spec.name}: not yet implemented\n`);
      process.exitCode = ExitCode.Error;
    });
  }
}
