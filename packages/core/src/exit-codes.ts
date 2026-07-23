/**
 * Exit-code taxonomy — single source shared by every command.
 * → wiki/cli-ux.md
 */
export const ExitCode = {
  /** clean */
  Clean: 0,
  /** drift / pending (scriptable) */
  Drift: 1,
  /** conflict / halt */
  Conflict: 2,
  /** pre-push secret gate blocked the push */
  SecretBlocked: 3,
  /** unexpected error */
  Error: 4,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];
