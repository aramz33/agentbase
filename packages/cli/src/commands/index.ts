import type { Command } from "commander";
import { ExitCode } from "@agentbase/core";

/** v1 command surface → wiki/cli-ux.md. Actions land in DAG order. */
const V1_COMMANDS: ReadonlyArray<{
  name: string;
  desc: string;
  options?: ReadonlyArray<[flags: string, desc: string]>;
}> = [
  { name: "init", desc: "manual bootstrap: create/clone repo, git auth, install wrapper" },
  { name: "push", desc: "build lock + skill bytes, secret gate, detached ff-push" },
  { name: "pull", desc: "reconstruct env (additive)" },
  {
    name: "apply",
    desc: "reconstruct env (additive on the auto path)",
    options: [
      ["--dry-run", "print the plan, mutate nothing"],
      ["--prune", "the only destructive path: snapshot + tombstone + confirm"],
      ["--rev <rev>", "re-apply a prior lock revision (declarative, not undo)"],
    ],
  },
  { name: "status", desc: "drift (device-vs-repo) + fork axis + pending/failed" },
  { name: "sync", desc: "interactive conflict resolution" },
  { name: "doctor", desc: "health checks (frozen list)" },
  { name: "update", desc: "advance pins deliberately" },
];

export function registerCommands(program: Command): void {
  for (const spec of V1_COMMANDS) {
    const cmd = program.command(spec.name).description(spec.desc);
    for (const [flags, desc] of spec.options ?? []) cmd.option(flags, desc);
    cmd.action(() => {
      process.stderr.write(`agentbase ${spec.name}: not yet implemented\n`);
      process.exitCode = ExitCode.Error;
    });
  }
}
