// Machine-level single-flight around every mutating run (apply / push). Kills multi-tab
// races and git index.lock collisions. → wiki/sync-and-concurrency.md
import { openSync, closeSync, writeSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export class Busy extends Error {
  constructor(public readonly holder: number) {
    super(`agentbase is already running (pid ${holder})`);
  }
}

/**
 * ponytail: exclusive-create (`wx`) + pid liveness, not a real `flock`. Node exposes no
 * flock without a native dep, and this covers the actual case — several Claude sessions on
 * one machine. Ceiling: not safe across NFS, and a pid can be recycled. Upgrade to a native
 * flock only if agentbase ever runs against a network home dir.
 */
export function acquire(lockPath: string): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  let fd: number;
  try {
    fd = openSync(lockPath, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const holder = Number(readFileSync(lockPath, "utf8").trim());
    if (holder && isAlive(holder)) throw new Busy(holder);
    // stale: the holder died without releasing (SIGKILL at SessionEnd is the expected case)
    rmSync(lockPath, { force: true });
    fd = openSync(lockPath, "wx");
  }
  writeSync(fd, String(process.pid));
  closeSync(fd);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    rmSync(lockPath, { force: true });
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM = alive but owned by another user
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Run `fn` holding the mutex; always releases, including on throw. */
export async function withLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  const release = acquire(lockPath);
  try {
    return await fn();
  } finally {
    release();
  }
}
