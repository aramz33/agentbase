import { createInterface } from "node:readline/promises";
import { tty } from "@agentbase/core";

export type Ask = (prompt: string) => Promise<string>;

/**
 * The typed confirmation every destructive path shares — the machine's own name, not `y`.
 * → wiki/tui-screens.md
 *
 * `--confirm=<name>` is the scripted form and skips the prompt entirely; a wrong value is a
 * refusal, not a re-ask, because a script that got the name wrong is a script pointed at the
 * wrong machine. Without it and without a terminal there is nothing to type into, so the
 * answer is no — the caller turns that into exit 2.
 */
export async function confirmMachine(
  machineId: string,
  supplied: string | undefined,
  ask?: Ask,
): Promise<boolean> {
  if (supplied !== undefined) return supplied === machineId;
  if (!ask && !tty.isInteractive()) return false;

  const rl = ask ? undefined : createInterface({ input: process.stdin, output: process.stdout });
  const prompt: Ask = ask ?? (async (q) => (await rl!.question(q)).trim());
  try {
    return (await prompt(`  type this machine's name to confirm (${machineId}) > `)) === machineId;
  } finally {
    rl?.close();
  }
}
