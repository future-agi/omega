/** The time a provider asks to wait, and how a person reads it. */

/** The longest wait that `read` finds on `error` or its causes, or 0. */
function longestWait(error: unknown, read: (entry: object) => unknown): number {
  let longest = 0;
  let entry = error;
  for (let depth = 0; depth < 8 && entry !== null && typeof entry === "object"; depth += 1) {
    const wait = read(entry);
    if (typeof wait === "number" && wait > longest) longest = wait;
    entry = (entry as { cause?: unknown }).cause;
  }
  return longest;
}

/** How long to wait before the next try: `Retry-After`, or else the soonest reset of the provider's limits. */
export const askedWaitMs = (error: unknown): number =>
  longestWait(error, (entry) => (entry as { retryAfterMs?: unknown }).retryAfterMs);

/** Set by @omega/core (model-provider-http-error.ts) when `Retry-After` itself named the time. */
const NAMED_WAIT = Symbol.for("omega.model-error.named-wait");

/** The time to tell a person: only one that the provider named, never one taken from its limits. */
export const namedWaitMs = (error: unknown): number =>
  longestWait(error, (entry) => (entry as { [NAMED_WAIT]?: unknown })[NAMED_WAIT]);

/** `ms` in words, never less than it is: `20 s`, `2 minutes`, `1 hour 30 minutes`. */
export function waitInWords(ms: number): string {
  const seconds = Math.ceil(ms / 1_000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.ceil(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const count = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? "" : "s"}`;
  return [
    ...(hours > 0 ? [count(hours, "hour")] : []),
    ...(minutes % 60 > 0 ? [count(minutes % 60, "minute")] : []),
  ].join(" ");
}
