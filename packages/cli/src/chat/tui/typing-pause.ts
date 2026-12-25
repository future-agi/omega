/**
 * How long a person stops between two parts of typing (ms). Keys of one sentence normally follow each other faster,
 * so a key with this much quiet on both sides counts as pressed alone.
 */
export const TYPING_PAUSE_MS = 300;

/**
 * A key that answers a question, such as a 1, counts when nothing follows it for this long (ms). Many people need longer
 * than a pause between two letters, and "1 more thing" must not answer. Enter right behind the key does not wait.
 */
export const KEY_ALONE_MS = 700;

/** The time since `at` (ms). After the system clock was set back, `at` counts as long ago, so no key waits for it. */
export function msSince(at: number, now: number = Date.now()): number {
  return now >= at ? now - at : Number.POSITIVE_INFINITY;
}
