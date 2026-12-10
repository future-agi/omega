/**
 * The metered `scanSecretsAndPii` of the injection screen's secret read (internal to `@omega/core`, not exported from
 * the package index).
 *
 * Both secret reads that `neutralise` in untrusted-tool-result-screen.ts runs on a string (HEAD's `secretRegions` and
 * the frozen c24b2111 read in untrusted-tool-result-screen-base-floor.ts) call `scanSecretsAndPii` through this module.
 * Outside {@link meteredRead} it is `scanSecretsAndPii` as is. Inside, each call is charged its characters against the
 * read's budget and checked against the read's deadline ({@link clockMs}), and a call past either throws
 * {@link SecretReadBoundExceeded} before it scans, so a read that asks for more than its bound stops at the bound.
 */
import { scanSecretsAndPii as scanAll } from "@omega/memory/guards";

/** Thrown by {@link scanSecretsAndPii} inside {@link meteredRead} when a call would pass the read's budget or deadline. */
export class SecretReadBoundExceeded extends Error {
  constructor(reason: string) {
    super(`secret read past its bound: ${reason}`);
    this.name = "SecretReadBoundExceeded";
  }
}

interface Meter {
  readonly budget: number;
  readonly longest: number;
  readonly deadline: number;
  chars: number;
}

let meter: Meter | undefined;

/** The clock of the deadline: milliseconds of the wall clock (`Date#getTime`); a deadline is a time on it. */
export function clockMs(): number {
  return new Date().getTime();
}

/** `scanSecretsAndPii` of `@omega/memory/guards`, charged to the read in progress when there is one (see {@link meteredRead}). */
export function scanSecretsAndPii(text: string): ReturnType<typeof scanAll> {
  if (meter !== undefined) {
    if (text.length > meter.longest) throw new SecretReadBoundExceeded(`a call of ${text.length} characters`);
    meter.chars += text.length;
    if (meter.chars > meter.budget) throw new SecretReadBoundExceeded(`${meter.chars} characters`);
    if (clockMs() > meter.deadline) throw new SecretReadBoundExceeded("the deadline");
  }
  return scanAll(text);
}

/**
 * `read()` with every `scanSecretsAndPii` call of this module charged to it: at most `longest` characters a call, at most
 * `budget` characters in all, none after `deadline` (a {@link clockMs} value). Throws what `read` throws, and
 * {@link SecretReadBoundExceeded} when a call passes a limit or `read` returns after `deadline`.
 */
export function meteredRead<T>(limits: { readonly budget: number; readonly longest: number; readonly deadline: number }, read: () => T): T {
  const outer = meter;
  meter = { budget: limits.budget, longest: limits.longest, deadline: limits.deadline, chars: 0 };
  try {
    const result = read();
    if (clockMs() > limits.deadline) throw new SecretReadBoundExceeded("the deadline");
    return result;
  } finally {
    meter = outer;
  }
}
