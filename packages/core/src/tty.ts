/**
 * The interactive gate — every prompt in this CLI sits behind it. → wiki/tui-design.md
 *
 * There was no `isTTY` check anywhere in either package, so `sync` built a readline against a
 * closed stdin, printed its question, and exited 0: a clean verdict nobody gave. That is the
 * worst shape this can take on the hook path, where nobody is watching. → LOG 2026-07-28
 *
 * Both streams, not stdin alone — a question written to a redirected stdout is one nobody can
 * read either, and the answer would be read from somewhere the asker cannot see.
 *
 * Injectable because the suite itself runs non-TTY: a test that had to mutate `process.stdin`
 * to reach either branch would be testing node, not this.
 */
export function isInteractive(
  stdin: { isTTY?: boolean } = process.stdin,
  stdout: { isTTY?: boolean } = process.stdout,
): boolean {
  return stdin.isTTY === true && stdout.isTTY === true;
}
