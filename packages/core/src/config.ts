// Per-machine agentbase state: ~/.agentbase/config.json. Never synced (it names this
// device and where its clone lives). → wiki/bootstrap.md
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { hostname } from "node:os";
import type { StorePaths } from "./store/paths.js";

export interface Config {
  schemaVersion: 1;
  repoUrl: string;
  repoPath: string;
  /** stable per-device id; the fork baseline is keyed per machine → wiki/fork-hashing.md */
  machineId: string;
}

export function read(paths: StorePaths): Config | undefined {
  if (!existsSync(paths.agentbaseConfig)) return undefined;
  return JSON.parse(readFileSync(paths.agentbaseConfig, "utf8")) as Config;
}

export function write(paths: StorePaths, config: Config): void {
  mkdirSync(paths.agentbaseHome, { recursive: true });
  writeFileSync(paths.agentbaseConfig, JSON.stringify(config, null, 2) + "\n");
}

/** ponytail: hostname is the id. Collides only across same-named machines; revisit if it bites. */
export function defaultMachineId(): string {
  return hostname().replace(/\.local$/, "");
}
