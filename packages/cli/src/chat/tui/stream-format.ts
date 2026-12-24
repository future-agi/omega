/**
 * Streaming render safety: split the accumulated stream into a STABLE prefix (safe to render as full
 * markdown) and a PENDING tail (an incomplete block that would mis-render until it closes).
 *
 * Three holdbacks (the caller renders `pending` raw/dim until it closes, then it all snaps stable):
 *  - FENCES (W1): a half-streamed fenced code block otherwise renders broken (the opener becomes an
 *    empty bordered block, the body leaks as paragraphs). The last unclosed fence onward is pending.
 *  - TABLES (W2-14): a half-streamed pipe table otherwise renders as flickering pipe-paragraphs, or
 *    worse re-lays-out on every row. An OPEN table at the tail — confirmed (header + delimiter with
 *    rows still arriving), a lone trailing `|`-led line (potential header), or header + a delimiter
 *    still being composed (`|---`) — is pending until a non-row line (e.g. a blank) closes the block.
 *    On settle the transcript renders the full message, so a table that ends the message still snaps.
 *  - BARE JSON: a whole-message `{` / `[` document that is a valid JSON prefix but not yet complete
 *    (json-document-prefix.ts; `[1] Smith …` or a leading link is prose, not a document). Mid-stream it otherwise
 *    flickers as prose (and pipes become tables) until settle, when `fenceBareJson` wraps it. Only
 *    the whole-message case is held — JSON after prose stays content. The live pane must NOT paint
 *    `pending` JSON (that is still a wall); hold a cursor until parse succeeds, then snap the card.
 *
 * Whole-message ```md / ```markdown wrappers are unwrapped FIRST (W2-14) — otherwise the wrapper
 * fence would hold the entire answer dim until the closing fence arrived at the very end.
 * Pure + testable.
 */
import { classifyJsonDocumentPrefix } from "./json-document-prefix.js";
import { isMatchingFenceClose, isTableDelimiterRow, looksLikeTableRow, parseFenceOpen, unwrapMarkdownFence, type FenceOpener } from "./markdown-format.js";

export interface StreamSplit {
  readonly stable: string;
  readonly pending: string;
}

/** A delimiter row still being composed at the stream tail: only pipes/colons/dashes/spaces, ≥1 pipe. */
function isDelimiterFragment(line: string): boolean {
  return line.includes("|") && /^[\s|:-]*$/.test(line);
}

/**
 * Index of the first line of an OPEN table at the tail of `lines`, or -1 when there is none.
 * A trailing table is open while nothing but row-like lines follow it — the block only closes when a
 * non-row line (typically a blank) arrives. One trailing `""` element is the ends-with-`\n` artifact
 * of the line-by-line reveal ("next line not started"), NOT a blank separator, so it is ignored.
 */
function openTableStart(lines: readonly string[]): number {
  let end = lines.length;
  if (end > 0 && (lines[end - 1] ?? "") === "") end -= 1;
  // The maximal trailing run of row-like lines (the only zone an open table can live in).
  let start = end;
  while (start > 0 && looksLikeTableRow(lines[start - 1] ?? "")) start -= 1;
  if (start >= end) return -1;
  // Confirmed open table: the earliest header + delimiter pair inside the run.
  for (let j = start; j + 1 < end; j += 1) {
    if (looksLikeTableRow(lines[j] ?? "") && isTableDelimiterRow(lines[j + 1] ?? "")) return j;
  }
  // Header + a delimiter row still being composed (`|`, `|:`, `|---|:` …) — hold both.
  if (end - start >= 2 && isDelimiterFragment(lines[end - 1] ?? "") && (lines[end - 2] ?? "").trimStart().startsWith("|")) {
    return end - 2;
  }
  // A lone trailing `|`-led line: a potential header awaiting its delimiter. Released (stable) the
  // moment the next line proves it is not a table.
  const last = (lines[end - 1] ?? "").trimStart();
  if (last.startsWith("|") && !isDelimiterFragment(last)) return end - 1;
  return -1;
}

export function splitStreamForRender(text: string): StreamSplit {
  const unwrapped = unwrapMarkdownFence(text);
  if (unwrapped.length === 0) {
    return { stable: "", pending: "" };
  }
  const lines = unwrapped.split("\n");
  let openFence: FenceOpener | null = null;
  let openIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (openFence === null) {
      const opened = parseFenceOpen(line);
      if (opened !== null) {
        openFence = opened;
        openIndex = i;
      }
    } else if (isMatchingFenceClose(line, openFence)) {
      openFence = null;
      openIndex = -1;
    }
  }
  if (openFence !== null && openIndex >= 0) {
    return {
      stable: lines.slice(0, openIndex).join("\n"),
      pending: lines.slice(openIndex).join("\n")
    };
  }
  // No open fence — hold back an open table at the tail (W2-14). Table lines inside CLOSED fences
  // can't reach here as the tail run: the closing fence line breaks the row run.
  const hold = openTableStart(lines);
  if (hold >= 0) {
    return {
      stable: lines.slice(0, hold).join("\n"),
      pending: lines.slice(hold).join("\n")
    };
  }
  if (isIncompleteJsonDocument(unwrapped)) {
    return { stable: "", pending: unwrapped };
  }
  return { stable: unwrapped, pending: "" };
}

/** Whole-message `{` / `[` that already parses. Mid-message JSON is content, not a document. */
export function isCompleteJsonDocument(text: string): boolean {
  return classifyJsonDocumentPrefix(text) === "complete";
}

/**
 * Whole-message JSON that has started arriving but is not yet complete — a valid JSON PREFIX, not
 * merely text whose first character is `[` or `{` (a citation list or a leading link is prose).
 */
export function isIncompleteJsonDocument(text: string): boolean {
  return classifyJsonDocumentPrefix(text) === "incomplete";
}
