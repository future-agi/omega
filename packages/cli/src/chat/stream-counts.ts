/**
 * An error text without the numbers that only say how much of an answer had arrived: "stream interrupted after 429
 * event(s) (503 bytes)" names no HTTP status, and must not be read as one.
 */
export function withoutStreamCounts(text: string): string {
  return text.replace(/\b\d+ event\(s\)(?: \(\d+ bytes\))?/giu, "some event(s)");
}
