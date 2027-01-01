/**
 * Streaming render safety: split the accumulated stream into a STABLE prefix (safe to render as full
 * markdown) and a PENDING tail (an incomplete block that would mis-render until it closes).
 *
 * Four holdbacks (the caller renders `pending` raw/dim or holds until it closes, then it snaps stable):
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
 *  - INCOMPLETE INLINE LINKS: on the trailing unterminated line, `[label](https://...` without a
 *    closing `)` renders `[label]` cleanly while holding back the partial destination `(https://...`
 *    so raw partial URLs never flash and jump mid-sentence.
 *
 * Also exports {@link splitFrozenMarkdownBlocks} to partition finalized top-level Markdown blocks
 * from the mutable trailing block so `StreamingAssistant` can render completed blocks inside
 * `React.memo` siblings for O(tail) streaming performance.
 *
 * Whole-message ```md / ```markdown wrappers are unwrapped FIRST (W2-14) — otherwise the wrapper
 * fence would hold the entire answer dim until the closing fence arrived at the very end.
 * Pure + testable.
 */
import { classifyJsonDocumentPrefix } from "./json-document-prefix.js";
import {
  isMatchingFenceClose,
  isTableDelimiterRow,
  isThematicBreak,
  looksLikeTableRow,
  parseFenceOpen,
  unwrapMarkdownFence,
  withEvenGaps,
  type FenceOpener,
} from "./markdown-format.js";

export interface StreamSplit {
  readonly stable: string;
  readonly pending: string;
}

export interface HeldInlineLink {
  /** The line with any trailing unterminated `(url...` link destination removed (leaving `[label]`). */
  readonly visible: string;
  /** The withheld trailing destination starting at `(`, or `""` when all links are closed. */
  readonly held: string;
}

export interface FrozenMarkdownBlock {
  /** Finalized Markdown block text (stable across subsequent stream deltas). */
  readonly text: string;
  /** True when a blank line separated this block from the next block. */
  readonly hasGapAfter: boolean;
}

export interface FrozenMarkdownBlocks {
  /** Finalized top-level blocks safe to memoize in `React.memo` siblings. */
  readonly frozen: readonly FrozenMarkdownBlock[];
  /** Mutable trailing block still receiving tokens (may be empty). */
  readonly tail: string;
}

/** A delimiter row still being composed at the stream tail: only pipes/colons/dashes/spaces, ≥1 pipe. */
function isDelimiterFragment(line: string): boolean {
  return line.includes("|") && /^[\s|:-]*$/.test(line);
}

/**
 * Hold back an incomplete inline Markdown link destination on a single trailing unterminated line:
 * `[label](https://example.com/in-progress` → `{ visible: "[label]", held: "(https://example.com/in-progress" }`.
 * Respects inline backtick code spans and balanced nested parentheses inside closed URLs.
 */
export function holdIncompleteInlineLinks(line: string): HeldInlineLink {
  if (!line.includes("](")) {
    return { visible: line, held: "" };
  }

  let i = 0;
  let inCodeTicks = 0;
  let bracketStart = -1;
  let unclosedParenAt = -1;

  while (i < line.length) {
    const ch = line[i]!;

    // Inline code spans: ignore markdown syntax inside backtick runs.
    if (ch === "`") {
      let run = 1;
      while (i + run < line.length && line[i + run] === "`") run += 1;
      if (inCodeTicks === 0) {
        inCodeTicks = run;
      } else if (inCodeTicks === run) {
        inCodeTicks = 0;
      }
      i += run;
      continue;
    }
    if (inCodeTicks > 0) {
      i += 1;
      continue;
    }

    // Backslash escape outside code spans.
    if (ch === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }

    if (ch === "[") {
      bracketStart = i;
      i += 1;
      continue;
    }

    if (ch === "]" && bracketStart >= 0 && line[i + 1] === "(") {
      const parenStart = i + 1;
      let depth = 1;
      let j = parenStart + 1;
      while (j < line.length && depth > 0) {
        const inner = line[j]!;
        if (inner === "\\" && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (inner === "(") depth += 1;
        else if (inner === ")") depth -= 1;
        j += 1;
      }
      if (depth > 0) {
        // Unclosed destination `(https://...` reaching the end of the line.
        unclosedParenAt = parenStart;
        break;
      }
      // Link closed cleanly; continue scanning for any later unclosed link on the same line.
      bracketStart = -1;
      i = j;
      continue;
    }

    if (ch === "]") {
      bracketStart = -1;
    }
    i += 1;
  }

  if (unclosedParenAt < 0) {
    return { visible: line, held: "" };
  }
  return {
    visible: line.slice(0, unclosedParenAt),
    held: line.slice(unclosedParenAt),
  };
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
  if (
    end - start >= 2 &&
    isDelimiterFragment(lines[end - 1] ?? "") &&
    (lines[end - 2] ?? "").trimStart().startsWith("|")
  ) {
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
      pending: lines.slice(openIndex).join("\n"),
    };
  }
  // No open fence — hold back an open table at the tail (W2-14). Table lines inside CLOSED fences
  // can't reach here as the tail run: the closing fence line breaks the row run.
  const hold = openTableStart(lines);
  if (hold >= 0) {
    return {
      stable: lines.slice(0, hold).join("\n"),
      pending: lines.slice(hold).join("\n"),
    };
  }
  if (isIncompleteJsonDocument(unwrapped)) {
    return { stable: "", pending: unwrapped };
  }
  // Trailing unterminated line: hold back incomplete inline link destination `[label](https://...`
  // so `[label]` renders cleanly without flashing partial URLs.
  if (!unwrapped.endsWith("\n")) {
    const lastNl = unwrapped.lastIndexOf("\n");
    const trailingLine = lastNl >= 0 ? unwrapped.slice(lastNl + 1) : unwrapped;
    const { visible, held } = holdIncompleteInlineLinks(trailingLine);
    if (held.length > 0) {
      const prefix = lastNl >= 0 ? unwrapped.slice(0, lastNl + 1) : "";
      return { stable: `${prefix}${visible}`, pending: held };
    }
  }
  return { stable: unwrapped, pending: "" };
}

/** A block starting like this may depend on surrounding context (fenced code/bare JSON/reference defs). */
const WHOLE_ONLY_START = /^\s*(?:```|~~~|[{[])/u;
const REF_LINK_DEF = /^\s{0,3}\[[^\]]+\]:\s+\S/u;

/**
 * Partition finalized top-level Markdown blocks from the mutable trailing block so streaming
 * renderers can wrap every completed block in `React.memo` for O(tail) re-renders.
 *
 * Safety invariants:
 *  - Never splits inside an open fenced code block, open block math (`$$` / `\[`), or open table.
 *  - Never splits whole-message JSON or text containing reference-style link definitions.
 *  - Each finalized block is immutable as new text appends to the tail.
 */
export function splitFrozenMarkdownBlocks(text: string): FrozenMarkdownBlocks {
  if (text.length === 0 || WHOLE_ONLY_START.test(text)) {
    return { frozen: [], tail: text };
  }
  const lines = withEvenGaps(text.split("\n"));
  // Reference link definitions anywhere in the message can resolve earlier links: keep together.
  if (lines.some((line) => REF_LINK_DEF.test(line))) {
    return { frozen: [], tail: text };
  }

  const frozen: FrozenMarkdownBlock[] = [];
  let blockStart = 0;
  let fence: FenceOpener | null = null;
  let inMath = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (fence !== null) {
      if (isMatchingFenceClose(line, fence)) fence = null;
      continue;
    }
    const opened = parseFenceOpen(line);
    if (opened !== null) {
      fence = opened;
      continue;
    }
    if (line.trim() === "$$" || /^\s*\\[[\]]\s*$/u.test(line)) {
      inMath = !inMath;
      continue;
    }
    if (inMath) continue;

    // A blank line followed by a non-blank line starting a new block finalizes the preceding block.
    if (line.trim() === "") {
      const next = lines[i + 1];
      if (
        next !== undefined &&
        next.trim() !== "" &&
        !isThematicBreak(next) &&
        !WHOLE_ONLY_START.test(next)
      ) {
        const chunk = lines.slice(blockStart, i).join("\n");
        if (chunk.trim().length > 0) {
          frozen.push({ text: chunk, hasGapAfter: true });
          blockStart = i + 1;
        }
      }
    }
  }

  const tail = lines.slice(blockStart).join("\n");
  return { frozen, tail };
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
