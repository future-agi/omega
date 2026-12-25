// No imports: connect/vendor-metadata.ts and connect/ollama-host.ts use these on the startup paths that must not load
// @omega/core (startup-fast-path.test.ts), so this module must not pull anything in.

/**
 * `text` without the `/` characters at its end, as `text.replace(/\/+$/, "")` gives it, in time linear in its length:
 * that pattern backtracks on a long run of slashes that does not reach the end.
 */
export function withoutTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47) end -= 1;
  return text.slice(0, end);
}

/**
 * `text` without the runs of `char` (one UTF-16 code unit) at its start and its end, as `text.replace(/^c+|c+$/g, "")`
 * gives it for that character (all of `text` when it holds nothing else), in time linear in its length: that pattern
 * backtracks on a long run of the character that does not reach the end.
 */
export function withoutEdgeRuns(text: string, char: string): string {
  const code = char.charCodeAt(0);
  let start = 0;
  while (start < text.length && text.charCodeAt(start) === code) start += 1;
  let end = text.length;
  while (end > start && text.charCodeAt(end - 1) === code) end -= 1;
  return text.slice(start, end);
}
