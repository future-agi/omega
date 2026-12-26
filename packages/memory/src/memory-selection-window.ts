/** Internal, synchronous view only. No cache, source mutation or new provider call. */
const MAX_VIEW = 2048;
const MAX_SOURCE = 32768;
const MAX_REQUEST = 262144;
const MAX_TERMS = 32;
/** The first line chat writes above a long message it kept only in part (conversation-memory-bound.ts in the CLI). */
const KEPT_IN_PART = /^\[long message, \d+ characters(?:, \d+ lines)?; only its start and end are kept here\]\n/;
const words = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Call only with the admitted bounded pool. Oversize requests retain the legacy prefix. */
export function createMemorySelectionWindow(query: string, contents: readonly string[]): (content: string) => string {
  const prefix = (content: string) => textStart(content, MAX_VIEW);
  if (contents.reduce((total, content) => total + content.length, 0) > MAX_REQUEST) return prefix;
  const terms = [...new Set(words(query.slice(0, MAX_VIEW)))].slice(0, MAX_TERMS);
  if (terms.length === 0) return prefix;
  return (content) => {
    // A message kept only in part was a long one: it gets the view the whole message had. Its first line says nothing
    // about the subject, so it is neither scored nor shown.
    const body = KEPT_IN_PART.exec(content)?.[0].length ?? 0;
    // The short-input fast path also makes the model adapter's second pass idempotent.
    if ((body === 0 && content.length <= MAX_VIEW) || content.length > MAX_SOURCE) return prefix(content);
    const spans: { start: number; end: number }[] = [];
    let start = body;
    // Fixed boundary pattern, never a query-built regex. Source offsets remain UTF-16.
    for (const boundary of content.matchAll(/[.!?](?=\s|$)|\n/g)) {
      const end = boundary.index! + 1;
      if (end <= body) continue;
      if (content.slice(start, end).trim().length > 0) spans.push({ start, end });
      start = end;
    }
    if (content.slice(start).trim().length > 0) spans.push({ start, end: content.length });
    let best = -1;
    let coverage = 0;
    for (let index = 0; index < spans.length; index += 1) {
      const span = spans[index]!;
      const tokens = new Set(words(content.slice(span.start, span.end)));
      const score = terms.filter((term) => tokens.has(term)).length;
      // Strict improvement preserves earliest-offset ties; no pairwise window enumeration.
      if (score > coverage) { best = index; coverage = score; }
    }
    if (best < 0) return prefix(content);
    // Keep both immediate neighbours, including local attribution and corrections. If the
    // whole local context cannot fit, do not silently substitute an incomplete sentence.
    const from = spans[Math.max(0, best - 1)]!.start;
    const to = spans[Math.min(spans.length - 1, best + 1)]!.end;
    const notice = `[excerpt UTF-16 ${from}:${to}; omitted context]\n`;
    if (notice.length + to - from > MAX_VIEW) return prefix(content);
    // Boundaries are punctuation/newline or source endpoints, never half a surrogate pair.
    return notice + content.slice(from, to);
  };
}
import { textStart } from "./internal/whole-text.js";
