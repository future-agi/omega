/**
 * The tokens of a recall query that join runs of letters and digits with `-`, `_`, `.` or `:`, for
 * `planMemoryRecallSearch` (`memory.ts`). Internal: not exported from the package.
 */

/**
 * Every token of `text` made of two or more runs of `[A-Za-z0-9]` joined by single `-`, `_`, `.` or `:` characters
 * ("run-2024.04", "sess_ab12:cd"), in text order, repeats kept.
 *
 * The text is read once. A match starts only where a run starts, takes every joined run after it, and the next search
 * starts where it ended; a run with nothing joined to it matches too and is then dropped. The same tokens came from
 * `/[A-Za-z0-9]+(?:[-_.:][A-Za-z0-9]+)+/g`, which needed a joined run before it could match, so on a long run with none
 * after it, it began again at every character of the run: time quadratic in the run's length.
 */
export function separatedRecallTokens(text: string): string[] {
  return Array.from(
    text.matchAll(/[A-Za-z0-9]+(?:[-_.:][A-Za-z0-9]+)*/g),
    (match) => match[0],
  ).filter((token) => /[-_.:]/.test(token));
}
