/**
 * Marking with the mouse and keyboard Select Mode in the full-screen chat. The program asks the terminal for the mouse
 * (the wheel has to scroll the chat), so the terminal's own marking is off, and the chat does it: drag, two clicks for a
 * word, three for a line, further than the window with the chat scrolling along, plus Vim-like keyboard Select Mode
 * (`Ctrl+Space` / `v`: `j`/`k`/`w`/`b`, visual highlight, `y` yank, `Esc` exit).
 *
 * Copied selections are soft-wrap-aware and strip decorative gutters (`│`, `┃`, `• `, `├─`, `└─`, line numbers, and
 * uniform card padding) while preserving explicit hard newlines and code-block indentation.
 *
 * One click on the name of a file or a web address opens it. What counts is the name that stood there when the button
 * went down, and the button has to come up at the same place: whoever drags, or clicks twice, marks.
 */
import { isWorkAddress } from "./work-flow-state.js";
import { regExpReplace, regExpTest } from "../../own-fields.js";
import { forTerminal } from "./answer-files.js";
import { bottomRowCount } from "./bottom-rows.js";
import {
  cellsOf,
  type DrawnLink,
  type DrawnRows,
  type DrawnText,
  lineAt,
  markCells,
  type TextPoint,
  textBetween,
  withWord,
  wordAt,
  wordsIn,
} from "./drawn-text.js";
import type { MouseButtonEvent } from "./mouse.js";
import { sameRows, sameWords } from "./same-words.js";

/** After so long without a movement nobody may hold the button any more: it can come up over another window, and the chat is not told. */
const RESTS_MS = 2000;
/** Two clicks at one place within this time belong together. */
const CLICKS_TOGETHER_MS = 400;
/** One step of the chat while the pointer is held beyond the window. */
const EDGE_STEP_MS = 40;
/** How long the word about a copy stands there. */
const COPIED_MS = 2_000;
/** A longer one, for each of its letters. */
const LETTER_MS = 90;
/** A name that was clicked stays lit so long. */
const LIT_MS = 250;

/** Options for cleaning copied screen selections (soft-wrap rejoining + gutter stripping). */
export interface CleanCopyOptions {
  /** Strip decorative gutters (`│`, `┃`, `• `, `├─`, `└─`, line numbers, outer padding). Default true. */
  readonly stripGutters?: boolean;
  /** Join soft-wrapped prose lines while preserving hard newlines and code-block newlines. Default true. */
  readonly joinSoftWraps?: boolean;
  /** Treat the entire selection as code (preserve every newline and internal indentation). */
  readonly isCode?: boolean;
  /** Explicit 0-based line indices known to be soft-wrapped continuations into the next line. */
  readonly softWrappedLines?: ReadonlySet<number>;
  /** Optional wrap width hint used for heuristic soft-wrap rejoining on plain strings. */
  readonly wrapWidth?: number;
}

/** Keyboard Select Mode states. */
export type SelectModeKind = "off" | "cursor" | "visual" | "visual-line";

/** Key metadata accepted by {@link ChatSelection.handleSelectModeKey}. */
export interface SelectModeKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly escape?: boolean;
  readonly return?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly shift?: boolean;
  readonly pageUp?: boolean;
  readonly pageDown?: boolean;
}

/** Immutable snapshot of keyboard Select Mode state. */
export interface SelectModeSnapshot {
  readonly active: boolean;
  readonly mode: SelectModeKind;
  readonly cursor: TextPoint | undefined;
  readonly anchor: TextPoint | undefined;
  readonly range: { readonly from: TextPoint; readonly to: TextPoint } | undefined;
}

/** Purely decorative box-border line (outside code blocks) that carries no user content. */
const BOX_BORDER_LINE_RE = /^\s*[┌┐└┘╭╮╰╯├┤┬┴┼─━═]+\s*$/u;
/** Line-numbered rail gutter (e.g. `  42 │   const x = 1;`). Consumes at most one space after the rail. */
const LINE_NUM_RAIL_GUTTER_RE = /^\s*\d+\s*[│┃┆┇║▎▌]\s?/u;
/** Diff line-numbered sign gutter (e.g. `  42 +  const x = 1;` or `  42 -  const x = 1;`). */
const LINE_NUM_DIFF_GUTTER_RE = /^\s*\d+\s+[+-]\s?/u;
/** Plain aligned line-number gutter (e.g. `  42  const x = 1;`). Does NOT match Markdown `1. item`. */
const LINE_NUM_PLAIN_GUTTER_RE = /^(\s*\d+)(\s{2,})/u;
/** Left vertical rail (e.g. `│ `, `┃ `, `▎ `). Consumes at most one space after the rail so code indent survives. */
const VERTICAL_RAIL_RE = /^\s*[│┃┆┇║▎▌▕]\s?/u;
/** Decorative tree/bullet chrome prefixes outside code blocks (preserves Markdown `- `, `* `, `1. `). */
const CHROME_PREFIX_RE = /^\s*(?:(?:├──|└──|├─|└─|╰─|╭─)\s*|•\s+|⏺\s+|⎿\s*|❯\s+|✦\s+)/u;
/** A fence opener/closer (` ``` ` or `~~~`). */
const FENCE_LINE_RE = /^\s*(`{3,}|~{3,})/u;
/** A line that starts a new Markdown block construct and must never be joined into the prior prose line. */
const BLOCK_START_RE = /^(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|```|~~~|\|)/u;
/** Pure gutter piece in a DrawnRows row (carries only rail/tree/line-number chrome). */
const PURE_GUTTER_PIECE_RE =
  /^\s*(?:[│┃┆┇║▎▌]|├──?|└──?|╰─|╭─|•|⏺|⎿|\d+\s*[│┃┆┇║▎▌]?|\d+\s+[+-])\s*$/u;

/** O(n) linear check/strip for a matching right-hand box border (`\s+[│┃║]\s*$`). */
function stripRightBoxBorder(line: string): string {
  const trimmed = line.trimEnd();
  if (trimmed.length < 2) return line;
  const last = trimmed[trimmed.length - 1]!;
  if (last !== "│" && last !== "┃" && last !== "║") return line;
  const beforeBorder = trimmed.slice(0, -1);
  const stripped = beforeBorder.trimEnd();
  return stripped.length < beforeBorder.length ? stripped : line;
}

/** O(n) linear trailing space/tab trim (avoids unanchored `/[ \t]+$/` quadratic backtracking). */
function trimTrailingHorizontalSpace(text: string): string {
  let end = text.length;
  while (end > 0) {
    const ch = text.charCodeAt(end - 1);
    if (ch !== 0x20 && ch !== 0x09) break;
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

/** O(n) linear leading/trailing newline trim. */
function trimEdgeNewlines(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) === 0x0a) start += 1;
  while (end > start && text.charCodeAt(end - 1) === 0x0a) end -= 1;
  return start === 0 && end === text.length ? text : text.slice(start, end);
}

/** O(n) linear check for a trailing HTTP(S) URL fragment without whitespace. */
function endsWithHttpUrl(text: string): boolean {
  let i = text.length - 1;
  while (i >= 0 && !/\s/u.test(text[i]!)) i -= 1;
  const tail = text.slice(i + 1);
  return (tail.startsWith("http://") && tail.length > 7) || (tail.startsWith("https://") && tail.length > 8);
}

/** Strip decorative TUI gutters from a single line while preserving code indentation when inside code. */
export function stripDecorativeGutter(
  line: string,
  options: { readonly inCodeBlock?: boolean; readonly lineNumbered?: boolean; readonly plainNumberGutterWidth?: number } = {},
): string {
  const inCode = options.inCodeBlock === true;
  const lineNumbered = options.lineNumbered === true;
  let out = line;

  // Strip matching right-hand box border when the line is enclosed in a box frame (`│ ... │`).
  if (/^\s*[│┃║]/u.test(out)) {
    out = stripRightBoxBorder(out);
  }

  // Strip leading rail before line numbers if wrapped in a card border (`│  12 │ code`).
  if (/^\s*[│┃┆┇║▎▌]\s*\d+\s*[│┃┆┇║▎▌]/u.test(out)) {
    out = out.replace(VERTICAL_RAIL_RE, "");
  }

  if (LINE_NUM_RAIL_GUTTER_RE.test(out)) {
    return out.replace(LINE_NUM_RAIL_GUTTER_RE, "");
  }

  if (lineNumbered && LINE_NUM_DIFF_GUTTER_RE.test(out)) {
    return out.replace(LINE_NUM_DIFF_GUTTER_RE, "");
  }

  if (lineNumbered && LINE_NUM_PLAIN_GUTTER_RE.test(out)) {
    const match = LINE_NUM_PLAIN_GUTTER_RE.exec(out);
    if (match !== null) {
      const stripCols =
        options.plainNumberGutterWidth !== undefined
          ? Math.min(match[0].length, options.plainNumberGutterWidth)
          : match[1]!.length + 2;
      return out.slice(stripCols);
    }
  }

  if (inCode) {
    // Inside code blocks: strip ONLY a decorative left vertical rail + at most one separator space,
    // preserving every space of actual code indentation.
    return VERTICAL_RAIL_RE.test(out) ? out.replace(VERTICAL_RAIL_RE, "") : out;
  }

  // Outside code blocks: peel nested rails and tree/bullet chrome (`│  ├─ `, `• `, `└─`, etc.).
  for (let pass = 0; pass < 4; pass += 1) {
    const before = out;
    if (VERTICAL_RAIL_RE.test(out)) {
      out = out.replace(VERTICAL_RAIL_RE, "");
    }
    if (CHROME_PREFIX_RE.test(out)) {
      out = out.replace(CHROME_PREFIX_RE, "");
    }
    if (out === before) break;
  }
  return out;
}

/** Detect which line indices belong to a line-numbered code or diff block. */
function detectLineNumberedMask(lines: readonly string[]): {
  readonly mask: readonly boolean[];
  readonly plainGutterWidths: ReadonlyMap<number, number>;
} {
  const mask = lines.map(() => false);
  const plainGutterWidths = new Map<number, number>();
  const numOf = (line: string): { readonly n: number; readonly kind: "rail" | "diff" | "plain"; readonly plainWidth?: number } | undefined => {
    const unwrapped = regExpTest(/^\s*[│┃┆┇║▎▌]\s*\d+/u, line) ? regExpReplace(line, VERTICAL_RAIL_RE, "") : line;
    const rail = /^\s*(\d+)\s*[│┃┆┇║▎▌]/u.exec(unwrapped);
    if (rail !== null) return { n: Number(rail[1]), kind: "rail" };
    const diff = /^\s*(\d+)\s+[+-]\s/u.exec(unwrapped);
    if (diff !== null) return { n: Number(diff[1]), kind: "diff" };
    const plain = LINE_NUM_PLAIN_GUTTER_RE.exec(unwrapped);
    if (plain !== null) return { n: Number(plain[1]!.trim()), kind: "plain", plainWidth: plain[1]!.length + 2 };
    return undefined;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const parsed = numOf(lines[i]!);
    if (parsed?.kind === "rail") {
      mask[i] = true;
    }
  }

  // Contiguous runs of >= 2 monotonically non-decreasing diff/plain line numbers.
  let runStart = -1;
  let lastNum = -1;
  const flushRun = (end: number): void => {
    if (runStart < 0) return;
    if (end - runStart >= 2) {
      let minPlain = Infinity;
      for (let k = runStart; k < end; k += 1) {
        const info = numOf(lines[k]!);
        if (info?.plainWidth !== undefined) minPlain = Math.min(minPlain, info.plainWidth);
      }
      for (let k = runStart; k < end; k += 1) {
        mask[k] = true;
        if (minPlain < Infinity) plainGutterWidths.set(k, minPlain);
      }
    }
    runStart = -1;
    lastNum = -1;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const info = numOf(lines[i]!);
    if (info !== undefined && (runStart < 0 || info.n >= lastNum)) {
      if (runStart < 0) runStart = i;
      lastNum = info.n;
    } else {
      flushRun(i);
    }
  }
  flushRun(lines.length);
  return { mask, plainGutterWidths };
}

/** Dedent uniform leading margin spaces across a list of lines while preserving relative indentation. */
function dedentCommonMargin(lines: readonly string[], preserveSingleLineIndent: boolean): readonly string[] {
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  if (nonEmpty.length === 0) return lines;
  if (nonEmpty.length === 1 && preserveSingleLineIndent) return lines;
  let minIndent = Infinity;
  for (const line of nonEmpty) {
    const match = /^( +)/u.exec(line);
    minIndent = Math.min(minIndent, match === null ? 0 : match[1]!.length);
    if (minIndent === 0) return lines;
  }
  if (!Number.isFinite(minIndent) || minIndent <= 0) return lines;
  return lines.map((line) => (line.trim().length === 0 ? "" : line.slice(minIndent)));
}

/** Join two soft-wrapped prose fragments cleanly without doubling or dropping word spacing. */
function joinSoftWrappedFragments(left: string, right: string): string {
  const rightTrimmed = right.replace(/^ +/u, "");
  if (left.length === 0) return rightTrimmed;
  if (rightTrimmed.length === 0) return left;
  if (left.endsWith(" ")) return `${trimTrailingHorizontalSpace(left)} ${rightTrimmed}`;
  // URL / path continuation broken across terminal width: do not inject a space mid-URL.
  if (endsWithHttpUrl(left) && !/^\s/u.test(right)) {
    return `${left}${rightTrimmed}`;
  }
  return `${left} ${rightTrimmed}`;
}

/**
 * Clean a copied screen selection:
 * - Strips decorative gutters (`│`, `┃`, `• `, `├─`, `└─`, line numbers, and uniform card margins)
 * - Preserves internal indentation inside fenced and line-numbered code blocks
 * - Joins soft-wrapped prose lines cleanly while preserving explicit hard newlines and code-block newlines
 * - Removes trailing spaces on every line
 */
export function cleanCopiedSelection(rawText: string, options: CleanCopyOptions = {}): string {
  if (rawText.length === 0) return "";
  const stripGutters = options.stripGutters !== false;
  const joinSoftWraps = options.joinSoftWraps !== false;
  const forceCode = options.isCode === true;
  const normalized = rawText.replace(/\r\n/gu, "\n");
  const rawLines = normalized.split("\n");
  const { mask: lineNumberedMask, plainGutterWidths } = stripGutters
    ? detectLineNumberedMask(rawLines)
    : { mask: rawLines.map(() => false), plainGutterWidths: new Map<number, number>() };

  // Track fenced code blocks so code newlines & indentation are never altered.
  interface ProcessedLine {
    readonly origIndex: number;
    text: string;
    readonly inCode: boolean;
    readonly isFence: boolean;
    readonly drop: boolean;
  }

  let openFenceChar: string | undefined;
  let openFenceLen = 0;
  const processed: ProcessedLine[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!;
    const strippedProbe = stripGutters ? raw.replace(VERTICAL_RAIL_RE, "") : raw;
    const fenceMatch = !forceCode ? FENCE_LINE_RE.exec(strippedProbe) : null;
    let isFence = false;
    let inCode = forceCode || lineNumberedMask[i] === true || openFenceChar !== undefined;

    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!;
      const char = marker[0]!;
      if (openFenceChar === undefined) {
        openFenceChar = char;
        openFenceLen = marker.length;
        isFence = true;
        inCode = true;
      } else if (char === openFenceChar && marker.length >= openFenceLen && strippedProbe.trim() === marker) {
        openFenceChar = undefined;
        openFenceLen = 0;
        isFence = true;
        inCode = true;
      }
    }

    if (stripGutters && !inCode && BOX_BORDER_LINE_RE.test(raw)) {
      processed.push({ origIndex: i, text: "", inCode: false, isFence: false, drop: true });
      continue;
    }

    const cleaned = stripGutters
      ? stripDecorativeGutter(raw, {
          inCodeBlock: inCode && !isFence,
          lineNumbered: lineNumberedMask[i] === true,
          ...(plainGutterWidths.has(i) ? { plainNumberGutterWidth: plainGutterWidths.get(i)! } : {}),
        })
      : raw;

    processed.push({
      origIndex: i,
      text: trimTrailingHorizontalSpace(cleaned),
      inCode,
      isFence,
      drop: false,
    });
  }

  const kept = processed.filter((entry) => !entry.drop);
  if (kept.length === 0) return "";

  // Dedent uniform outer margin per contiguous code/prose segment so code blocks keep exact internal indent
  // while removing card left-padding.
  if (stripGutters) {
    let segStart = 0;
    while (segStart < kept.length) {
      const segCode = kept[segStart]!.inCode && !kept[segStart]!.isFence;
      let segEnd = segStart + 1;
      while (segEnd < kept.length && (kept[segEnd]!.inCode && !kept[segEnd]!.isFence) === segCode) {
        segEnd += 1;
      }
      const slice = kept.slice(segStart, segEnd).map((e) => e.text);
      const dedented = dedentCommonMargin(slice, segCode);
      for (let k = segStart; k < segEnd; k += 1) {
        kept[k]!.text = dedented[k - segStart]!;
      }
      segStart = segEnd;
    }
  }

  // Rejoin soft-wrapped prose lines while strictly preserving explicit hard newlines and code-block newlines.
  const outLines: string[] = [];
  for (let i = 0; i < kept.length; i += 1) {
    const entry = kept[i]!;
    let combined = entry.text;

    while (joinSoftWraps && !entry.inCode && !entry.isFence && i + 1 < kept.length) {
      const next = kept[i + 1]!;
      if (next.inCode || next.isFence) break;
      const curTrim = combined.trim();
      const nextTrim = next.text.trim();
      if (curTrim.length === 0 || nextTrim.length === 0) break;
      if (BLOCK_START_RE.test(nextTrim)) break;

      const curOrigIndex = kept[i]!.origIndex;
      const explicitSoftWrap = options.softWrappedLines?.has(curOrigIndex) === true;
      let heuristicSoftWrap = false;
      if (!explicitSoftWrap && options.wrapWidth !== undefined && options.wrapWidth > 8) {
        const firstNextWord = nextTrim.split(/\s+/u)[0] ?? "";
        const rawLen = kept[i]!.text.trimEnd().length;
        heuristicSoftWrap =
          rawLen > 0 &&
          rawLen + 1 + firstNextWord.length > options.wrapWidth &&
          !/[.:!?]$/u.test(curTrim);
      }

      if (!explicitSoftWrap && !heuristicSoftWrap) break;
      combined = joinSoftWrappedFragments(combined, next.text);
      i += 1;
    }

    outLines.push(trimTrailingHorizontalSpace(combined));
  }

  return trimEdgeNewlines(outLines.join("\n"));
}

/**
 * Extract clean text from rendered {@link DrawnRows} between `from` and `to`:
 * - Strips pure left-gutter pieces (rails, tree stems, line numbers) before joining
 * - Tracks `goesOn` soft-wrap flags accurately even when rows carry left gutters
 * - Applies {@link cleanCopiedSelection} to preserve code indentation and remove trailing spaces
 */
function contentPiecesOf(row: readonly DrawnText[] | undefined, stripGutters: boolean): readonly DrawnText[] {
  const allPieces = wordsIn(row);
  if (!stripGutters || allPieces.length <= 1) return allPieces;
  let startIdx = 0;
  while (startIdx < allPieces.length - 1 && PURE_GUTTER_PIECE_RE.test(allPieces[startIdx]!.text)) {
    startIdx += 1;
  }
  return allPieces.slice(startIdx);
}

function blockMarginOf(rows: DrawnRows, row: number, stripGutters: boolean): number {
  let margin = Infinity;
  let blank = Infinity;
  const look = (at: number): boolean => {
    const first = contentPiecesOf(rows[at], stripGutters).find((piece) => piece.text.trim().length > 0);
    if (first?.text.startsWith(" ") === true) blank = Math.min(blank, first.x);
    else if (first !== undefined) margin = Math.min(margin, first.x);
    return first !== undefined;
  };
  for (let at = row; at >= 0 && look(at); at -= 1);
  for (let at = row + 1; at < rows.length && look(at); at += 1);
  const from = margin === Infinity ? blank : margin;
  return from === Infinity ? 0 : from;
}

function rowContinues(rows: DrawnRows, row: number): boolean {
  const last = rows[row]?.at(-1);
  const next = rows[row + 1];
  const edge = (piece: DrawnText): number => piece.x - (piece.setIn ?? 0);
  return last?.goesOn === true && next?.length === 1 && edge(next[0]!) === edge(last);
}

export function extractCleanDrawnText(
  rows: DrawnRows,
  from: { readonly row: number; readonly col: number },
  to?: { readonly row: number; readonly col: number },
  options: CleanCopyOptions = {},
): string {
  const stripGutters = options.stripGutters !== false;
  const joinSoftWraps = options.joinSoftWraps !== false;
  if (!stripGutters && !joinSoftWraps) {
    return textBetween(rows, from, to);
  }

  const lines: string[] = [];
  const softWrappedLines = new Set<number>();
  let isLeadingBlank = true;
  let prevDirectlyJoined = false;

  for (
    let row = Math.max(0, from.row);
    row < rows.length && (to === undefined || row <= to.row);
    row += 1
  ) {
    const firstCol = row === from.row ? from.col : 0;
    const lastCol = to !== undefined && row === to.row ? to.col : Infinity;
    const contentPieces = contentPiecesOf(rows[row], stripGutters);
    if (contentPieces.length === 0 && isLeadingBlank) continue;
    isLeadingBlank = false;

    const isDirectContinuation = prevDirectlyJoined;
    const directJoinNext = joinSoftWraps && rowContinues(rows, row) && (to === undefined || row < to.row);
    const baseAt = isDirectContinuation
      ? (contentPieces[0]?.x ?? 0)
      : blockMarginOf(rows, row, stripGutters);

    let line = "";
    let cursorX = baseAt;
    let hasContent = false;
    let rowGoesOn = false;

    for (const piece of contentPieces) {
      const keptCells = cellsOf(piece.text).filter(
        (cell) => piece.x + cell.at + cell.width > firstCol && piece.x + cell.at <= lastCol,
      );
      if (keptCells.length === 0) continue;
      const begins = piece.x + keptCells[0]!.at;
      if (hasContent || begins > firstCol) {
        const refX = Math.max(cursorX, hasContent ? 0 : firstCol);
        if (begins > refX) {
          line += " ".repeat(begins - refX);
        }
      }
      line += keptCells.map((cell) => cell.value).join("");
      cursorX = begins + keptCells.reduce((sum, cell) => sum + cell.width, 0);
      hasContent = true;
      if (piece.goesOn) rowGoesOn = true;
    }

    if (isDirectContinuation && lines.length > 0) {
      lines[lines.length - 1] += line;
    } else {
      const outIndex = lines.length;
      lines.push(line);
      if (!directJoinNext && rowGoesOn && (to === undefined || row < to.row)) {
        softWrappedLines.add(outIndex);
      }
    }
    prevDirectlyJoined = directJoinNext;
  }

  if (lines.length === 0) return "";
  return cleanCopiedSelection(lines.join("\n"), {
    ...options,
    softWrappedLines,
  });
}

/** What the marks need to know about the scrolling chat. Rows of the window count from 0. */
export interface MarkedChat {
  /** The message that is drawn in this row of the window, and its own row there. */
  readonly pointAt: (row: number) => { readonly id: string; readonly row: number } | undefined;
  /** The terminal row (from 0) of the window's first row, and its height. */
  readonly window: () => { readonly top: number; readonly rows: number };
  /** The messages that are drawn now, in order, with their text. */
  readonly drawn: () => readonly string[];
  readonly textOf: (
    id: string,
    within?: { readonly from: number; readonly to: number },
  ) => DrawnRows | undefined;
  /** Optional raw source Markdown for a message id (used when yanking a full message in Select Mode). */
  readonly rawTextOf?: (id: string) => string | undefined;
  /** The place of a message in the chat. */
  readonly order: (id: string) => number;
  /** The messages between two of them, with both. */
  readonly between: (from: string, to: string) => readonly string[];
  /** False when there was nowhere to go. */
  readonly scrollBy: (rows: number) => boolean;
  /** Nothing moves while somebody marks. */
  readonly hold: (held: boolean) => void;
  readonly repaint: () => void;
  /** Puts the text on the clipboard; returns the word that says so, and a shorter one for a narrow window. */
  readonly copy: (text: string) => readonly string[];
  /** Whether mouse selection release automatically copies to clipboard (default true). */
  readonly copyOnSelect?: boolean | (() => boolean);
  /** That word stands on the screen. */
  readonly said?: (word: string) => void;
  /** The found words stand in other rows now. */
  readonly foundMoved?: (from: TextPoint, to: TextPoint) => void;
  /** The found words are not in their message any more. */
  readonly foundLost?: () => void;
  /** The pointer rests while the button is held, or it moves again. */
  readonly rests?: (isResting: boolean) => void;
  /** The width of the window, for the word about a copy. */
  readonly columns: () => number;
  /** What opens in this cell of a message, as it is drawn there. Nothing where that row does not stand in row `onScreen` of the terminal. */
  readonly linkAt?: (
    id: string,
    row: number,
    col: number,
    onScreen: number,
  ) => DrawnLink | undefined;
  /** Opens it. False where a click opens nothing now: then it is an ordinary click. */
  readonly open?: (address: string) => boolean;
  /** Called while a clickable link/WorkFlowCard row is held pressed (`undefined` on release/drag-out). */
  readonly onPressLink?: (address: string | undefined) => void;
}

interface Range {
  readonly from: TextPoint;
  readonly to: TextPoint;
}

const isSamePlace = (a: TextPoint, b: TextPoint): boolean =>
  a.id === b.id && a.row === b.row && a.col === b.col;

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

/** Row text reconstructed as a flat cell-aligned string for keyboard Select Mode cursor motion. */
function flatRowLine(rows: DrawnRows | undefined, rowIndex: number): { readonly text: string; readonly firstCol: number; readonly lastCol: number } {
  const pieces = wordsIn(rows?.[rowIndex]);
  if (pieces.length === 0) return { text: "", firstCol: 0, lastCol: 0 };
  let out = "";
  let col = 0;
  let firstCol = Infinity;
  for (const piece of pieces) {
    if (piece.x > col) {
      out += " ".repeat(piece.x - col);
      col = piece.x;
    }
    if (piece.text.trim().length > 0) {
      const lead = /^( *)/u.exec(piece.text)?.[1]?.length ?? 0;
      firstCol = Math.min(firstCol, piece.x + lead);
    }
    out += piece.text;
    col += piece.text.length;
  }
  const trimmedEnd = out.trimEnd();
  return {
    text: trimmedEnd,
    firstCol: firstCol === Infinity ? 0 : firstCol,
    lastCol: Math.max(0, trimmedEnd.length - 1),
  };
}

export class ChatSelection {
  private marked: Range | undefined;
  /** The words that were found (chat-find.ts): shown as a mark is, but no key takes it away, and Ctrl+C does not copy it. */
  private found: Range | undefined;
  /** The message they stand in, as it was drawn then. */
  private foundText: DrawnRows | undefined;
  private press:
    | {
        readonly at: number;
        readonly col: number;
        /** The row of the terminal: the window can begin in another one while the button is held. */
        readonly line: number;
        readonly clicks: number;
        readonly start: Range;
        /** The address under the button when it went down. */
        readonly link: string | undefined;
      }
    | undefined;
  /** The name that is being clicked. */
  private lit: Range | undefined;
  private litTimer: ReturnType<typeof setTimeout> | undefined;
  private pointer: { readonly col: number; readonly line: number } | undefined;
  /** The chat was scrolled while the button is held: only then other words come under a pointer that rests. */
  private isCarried = false;
  /** The marked words are not in the chat any more. */
  private isLost = false;
  private lastClick:
    | { readonly at: number; readonly col: number; readonly line: number; readonly clicks: number }
    | undefined;
  private edge: ReturnType<typeof setInterval> | undefined;
  private restTimer: ReturnType<typeof setTimeout> | undefined;
  private words: readonly string[] | undefined;
  private wordTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The text of marked messages, kept while they were drawn: the end of a long mark has left the screen. The places of the mark count in these
   * rows, so what is copied is what was marked.
   */
  private readonly texts = new Map<string, DrawnRows>();

  /** Vim-like keyboard Select Mode state. */
  private selectKind: SelectModeKind = "off";
  private selectCursor: TextPoint | undefined;
  private selectAnchor: TextPoint | undefined;

  constructor(
    private readonly chat: MarkedChat,
    private readonly now: () => number = Date.now,
  ) {}

  get isMarked(): boolean {
    return this.marked !== undefined;
  }

  get selectModeKind(): SelectModeKind {
    return this.selectKind;
  }

  get isSelectMode(): boolean {
    return this.selectKind !== "off";
  }

  selectModeState(): SelectModeSnapshot {
    return {
      active: this.selectKind !== "off",
      mode: this.selectKind,
      cursor: this.selectCursor,
      anchor: this.selectAnchor,
      range: this.selectKind !== "off" ? this.marked : undefined,
    };
  }

  private shouldCopyOnSelect(): boolean {
    const setting = this.chat.copyOnSelect;
    if (typeof setting === "function") return setting();
    return setting !== false;
  }

  /** Enter Vim-like keyboard Select Mode at the first visible text row. */
  enterSelectMode(kind: "cursor" | "visual" | "visual-line" = "visual"): boolean {
    const { rows } = this.chat.window();
    if (rows <= 0) return false;
    let initial: TextPoint | undefined;
    for (let r = 0; r < rows; r += 1) {
      const place = this.chat.pointAt(r);
      if (place === undefined) continue;
      const drawn = this.chat.textOf(place.id);
      const info = flatRowLine(drawn, place.row);
      if (info.text.length > 0) {
        initial = { id: place.id, row: place.row, col: info.firstCol };
        break;
      }
      initial ??= { id: place.id, row: place.row, col: 0 };
    }
    if (initial === undefined) return false;
    this.letGo();
    this.light(undefined);
    this.selectKind = kind;
    this.selectCursor = initial;
    this.selectAnchor = kind === "cursor" ? undefined : initial;
    this.chat.hold(true);
    this.syncSelectModeRange();
    return true;
  }

  /** Exit keyboard Select Mode and clear the visual selection highlight. */
  exitSelectMode(): void {
    if (this.selectKind === "off") return;
    this.selectKind = "off";
    this.selectCursor = undefined;
    this.selectAnchor = undefined;
    this.marked = undefined;
    this.isLost = false;
    this.texts.clear();
    this.chat.hold(false);
    this.chat.repaint();
  }

  /** Handle a Vim-like Select Mode keypress (`Ctrl+Space`/`v` enter, `j`/`k`/`h`/`l`/`w`/`b`, `v`/`V`, `y` yank, `Esc` exit). */
  handleSelectModeKey(ch: string, key: SelectModeKey = {}): boolean {
    const isCtrlSpace = ch === "\u0000" || (key.ctrl === true && ch === " ");
    if (this.selectKind === "off") {
      if (isCtrlSpace || (ch === "v" && !key.ctrl && !key.meta)) {
        return this.enterSelectMode("visual");
      }
      if (ch === "V" && !key.ctrl && !key.meta) {
        return this.enterSelectMode("visual-line");
      }
      return false;
    }

    if (key.escape === true || ch === "q") {
      this.exitSelectMode();
      return true;
    }
    if (ch === "y" || key.return === true) {
      this.yankSelectMode();
      return true;
    }
    if (ch === "v" && !key.ctrl && !key.meta) {
      if (this.selectKind === "visual") {
        this.selectKind = "cursor";
        this.selectAnchor = undefined;
      } else {
        this.selectKind = "visual";
        this.selectAnchor = this.selectCursor;
      }
      this.syncSelectModeRange();
      return true;
    }
    if (ch === "V" && !key.ctrl && !key.meta) {
      if (this.selectKind === "visual-line") {
        this.selectKind = "cursor";
        this.selectAnchor = undefined;
      } else {
        this.selectKind = "visual-line";
        this.selectAnchor = this.selectCursor;
      }
      this.syncSelectModeRange();
      return true;
    }
    if (ch === "j" || key.downArrow === true) {
      this.moveSelectRow(1);
      return true;
    }
    if (ch === "k" || key.upArrow === true) {
      this.moveSelectRow(-1);
      return true;
    }
    if (ch === "h" || key.leftArrow === true) {
      this.moveSelectCol(-1);
      return true;
    }
    if (ch === "l" || key.rightArrow === true) {
      this.moveSelectCol(1);
      return true;
    }
    if (ch === "w") {
      this.moveSelectWord(1);
      return true;
    }
    if (ch === "b") {
      this.moveSelectWord(-1);
      return true;
    }
    if (ch === "0" || ch === "^") {
      if (this.selectCursor !== undefined) {
        const info = flatRowLine(this.chat.textOf(this.selectCursor.id), this.selectCursor.row);
        this.selectCursor = { ...this.selectCursor, col: ch === "^" ? info.firstCol : 0 };
        this.syncSelectModeRange();
      }
      return true;
    }
    if (ch === "$") {
      if (this.selectCursor !== undefined) {
        const info = flatRowLine(this.chat.textOf(this.selectCursor.id), this.selectCursor.row);
        this.selectCursor = { ...this.selectCursor, col: info.lastCol };
        this.syncSelectModeRange();
      }
      return true;
    }
    if (ch === "g" || ch === "G") {
      const { rows } = this.chat.window();
      const targetRow = ch === "g" ? 0 : Math.max(0, rows - 1);
      const place = this.chat.pointAt(targetRow);
      if (place !== undefined) {
        const info = flatRowLine(this.chat.textOf(place.id), place.row);
        this.selectCursor = { id: place.id, row: place.row, col: info.firstCol };
        this.syncSelectModeRange();
      }
      return true;
    }
    if (key.pageDown === true || key.pageUp === true) {
      const step = Math.max(1, this.chat.window().rows - 2);
      this.moveSelectRow(key.pageDown === true ? step : -step);
      return true;
    }
    return false;
  }

  /** Yank the active Select Mode range as clean soft-wrap-aware, gutter-stripped text/Markdown and exit Select Mode. */
  yankSelectMode(): string | undefined {
    if (this.selectKind === "off" || this.marked === undefined) return undefined;
    const text = this.selectedText();
    if (text.length === 0) {
      this.exitSelectMode();
      return undefined;
    }
    this.say(this.chat.copy(text));
    this.exitSelectMode();
    return text;
  }

  /** Return the currently selected clean text without modifying selection state. */
  selectedText(): string {
    if (this.marked === undefined) return "";
    const { from, to } = this.marked;
    // In full-message visual-line mode, prefer exact raw source Markdown when available.
    if (this.selectKind === "visual-line" && from.id === to.id && this.chat.rawTextOf !== undefined) {
      const rows = this.texts.get(from.id) ?? this.chat.textOf(from.id);
      if (rows !== undefined && from.row === 0 && to.row >= rows.length - 1) {
        const raw = this.chat.rawTextOf(from.id);
        if (raw !== undefined && raw.length > 0) return raw;
      }
    }
    return this.chat
      .between(from.id, to.id)
      .map((id) => {
        const rows = this.texts.get(id) ?? this.chat.textOf(id) ?? [];
        return extractCleanDrawnText(
          rows,
          id === from.id ? from : { row: 0, col: 0 },
          id === to.id ? to : undefined,
        );
      })
      .filter((part) => part.length > 0)
      .join("\n\n")
      .replace(/^\n+|\n+$/gu, "");
  }

  private visibleRowOf(point: TextPoint): number | undefined {
    const { rows } = this.chat.window();
    for (let r = 0; r < rows; r += 1) {
      const at = this.chat.pointAt(r);
      if (at !== undefined && at.id === point.id && at.row === point.row) return r;
    }
    return undefined;
  }

  private moveSelectRow(delta: number): void {
    if (this.selectCursor === undefined) return;
    const { rows } = this.chat.window();
    if (rows <= 0) return;
    const currentVisible = this.visibleRowOf(this.selectCursor);
    if (currentVisible === undefined) {
      const fallback = this.chat.pointAt(delta > 0 ? rows - 1 : 0);
      if (fallback !== undefined) {
        const info = flatRowLine(this.chat.textOf(fallback.id), fallback.row);
        this.selectCursor = { id: fallback.id, row: fallback.row, col: Math.min(this.selectCursor.col, info.lastCol) };
        this.syncSelectModeRange();
      }
      return;
    }
    const target = currentVisible + delta;
    if (target < 0) {
      this.chat.scrollBy(-target);
      const topPlace = this.chat.pointAt(0);
      if (topPlace !== undefined) {
        const info = flatRowLine(this.chat.textOf(topPlace.id), topPlace.row);
        this.selectCursor = { id: topPlace.id, row: topPlace.row, col: Math.min(this.selectCursor.col, info.lastCol) };
      }
    } else if (target >= rows) {
      this.chat.scrollBy(-(target - rows + 1));
      const botPlace = this.chat.pointAt(rows - 1);
      if (botPlace !== undefined) {
        const info = flatRowLine(this.chat.textOf(botPlace.id), botPlace.row);
        this.selectCursor = { id: botPlace.id, row: botPlace.row, col: Math.min(this.selectCursor.col, info.lastCol) };
      }
    } else {
      const nextPlace = this.chat.pointAt(target);
      if (nextPlace !== undefined) {
        const info = flatRowLine(this.chat.textOf(nextPlace.id), nextPlace.row);
        const clampedCol = Math.max(info.firstCol, Math.min(this.selectCursor.col, info.lastCol));
        this.selectCursor = { id: nextPlace.id, row: nextPlace.row, col: clampedCol };
      }
    }
    this.syncSelectModeRange();
  }

  private moveSelectCol(delta: number): void {
    if (this.selectCursor === undefined) return;
    const info = flatRowLine(this.chat.textOf(this.selectCursor.id), this.selectCursor.row);
    const nextCol = Math.max(0, Math.min(info.lastCol, this.selectCursor.col + delta));
    this.selectCursor = { ...this.selectCursor, col: nextCol };
    this.syncSelectModeRange();
  }

  private moveSelectWord(direction: 1 | -1): void {
    if (this.selectCursor === undefined) return;
    const info = flatRowLine(this.chat.textOf(this.selectCursor.id), this.selectCursor.row);
    const line = info.text;
    let col = Math.min(Math.max(0, this.selectCursor.col), Math.max(0, line.length - 1));
    if (direction === 1) {
      // Advance past current word (or punctuation), then past whitespace to the next word start.
      if (col < line.length && WORD_CHAR_RE.test(line[col]!)) {
        while (col < line.length && WORD_CHAR_RE.test(line[col]!)) col += 1;
      } else if (col < line.length && !/\s/u.test(line[col]!)) {
        while (col < line.length && !/\s/u.test(line[col]!) && !WORD_CHAR_RE.test(line[col]!)) col += 1;
      }
      while (col < line.length && /\s/u.test(line[col]!)) col += 1;
      if (col < line.length) {
        this.selectCursor = { ...this.selectCursor, col };
        this.syncSelectModeRange();
        return;
      }
      // Wrap onto the start of the next visible row.
      const vis = this.visibleRowOf(this.selectCursor);
      const { rows } = this.chat.window();
      if (vis !== undefined && vis + 1 < rows) {
        const nextPlace = this.chat.pointAt(vis + 1);
        if (nextPlace !== undefined) {
          const nextInfo = flatRowLine(this.chat.textOf(nextPlace.id), nextPlace.row);
          this.selectCursor = { id: nextPlace.id, row: nextPlace.row, col: nextInfo.firstCol };
          this.syncSelectModeRange();
        }
      }
      return;
    }

    // Backward word start (`b`).
    if (col > 0) {
      col -= 1;
      while (col > 0 && /\s/u.test(line[col]!)) col -= 1;
      if (WORD_CHAR_RE.test(line[col]!)) {
        while (col > 0 && WORD_CHAR_RE.test(line[col - 1]!)) col -= 1;
      } else if (!/\s/u.test(line[col]!)) {
        while (col > 0 && !/\s/u.test(line[col - 1]!) && !WORD_CHAR_RE.test(line[col - 1]!)) col -= 1;
      }
      this.selectCursor = { ...this.selectCursor, col };
      this.syncSelectModeRange();
      return;
    }
    const vis = this.visibleRowOf(this.selectCursor);
    if (vis !== undefined && vis > 0) {
      const prevPlace = this.chat.pointAt(vis - 1);
      if (prevPlace !== undefined) {
        const prevInfo = flatRowLine(this.chat.textOf(prevPlace.id), prevPlace.row);
        this.selectCursor = { id: prevPlace.id, row: prevPlace.row, col: prevInfo.lastCol };
        this.syncSelectModeRange();
      }
    }
  }

  private syncSelectModeRange(): void {
    if (this.selectCursor === undefined) return;
    const anchor = this.selectAnchor ?? this.selectCursor;
    const [start, end] = this.isBefore(this.selectCursor, anchor)
      ? [this.selectCursor, anchor]
      : [anchor, this.selectCursor];
    const range: Range =
      this.selectKind === "visual-line"
        ? {
            from: { ...start, col: 0 },
            to: { ...end, col: Number.MAX_SAFE_INTEGER },
          }
        : { from: start, to: end };
    this.marked = range;
    this.isLost = false;
    // Cache drawn texts for every visible message covered by the visual selection.
    const fromOrder = this.chat.order(range.from.id);
    const toOrder = this.chat.order(range.to.id);
    for (const id of this.chat.drawn()) {
      const at = this.chat.order(id);
      if (at >= fromOrder && at <= toOrder) {
        const drawn = this.chat.textOf(id);
        if (drawn !== undefined) this.texts.set(id, drawn);
      }
    }
    this.chat.repaint();
  }

  /** A button of the mouse. Returns "opened" for a click on a name, "click" for another one that marked nothing. */
  mouse(event: MouseButtonEvent): "opened" | "click" | "marking" | "beside" {
    const col = event.col - 1;
    const line = event.row - 1;
    if (event.kind === "press") {
      this.exitSelectMode();
      this.clear(); // the button before may never have come up here
      const { top, rows } = this.chat.window();
      if (event.button !== "left" || line < top || line >= top + rows) return "beside";
      return this.pressed(col, line, line - top);
    }
    if (this.press === undefined) return "beside";
    if (event.kind === "drag") {
      this.moves();
      // On clickable WorkFlowCard rows, tolerate 1-cell trackpad wobble before turning a click into a drag-select.
      const isWorkPress = this.press.link !== undefined && isWorkAddress(this.press.link);
      const movedEnough = isWorkPress
        ? Math.abs(col - this.press.col) >= 2 || line !== this.press.line
        : col !== this.press.col || line !== this.press.line;
      if (movedEnough || this.marked !== undefined) {
        this.pointer = { col, line };
        this.chat.onPressLink?.(undefined);
        this.light(undefined);
        this.follow();
        this.scrollAtEdge();
      }
      return "marking";
    }
    const isWorkPress = this.press.link !== undefined && isWorkAddress(this.press.link);
    const isSamePlace = isWorkPress
      ? Math.abs(col - this.press.col) <= 1 && line === this.press.line
      : col === this.press.col && line === this.press.line;
    return this.released(isSamePlace);
  }

  private pressed(col: number, line: number, row: number): "marking" | "beside" {
    const place = this.chat.pointAt(row);
    if (place === undefined) return "beside";
    const at = this.now();
    const last = this.lastClick;
    const again =
      last !== undefined &&
      at - last.at < CLICKS_TOGETHER_MS &&
      last.line === line &&
      Math.abs(last.col - col) <= 1;
    const under = this.chat.linkAt?.(place.id, place.row, col, this.chat.window().top + row);
    // A row that opens and closes takes every click: whoever clicks it twice wants it as it was, and marks no word in it.
    const clicks = again && !(under !== undefined && isWorkAddress(under.address)) ? (last.clicks % 3) + 1 : 1;
    const start = this.unitAt({ ...place, col }, clicks);
    // The second click of two marks the word: the first one has opened it.
    const link = clicks === 1 ? under : undefined;
    this.lastClick = { at, col, line, clicks };
    this.press = { at, col, line, clicks, start, link: link?.address };
    this.texts.clear();
    const text = this.chat.textOf(place.id);
    if (text !== undefined) this.texts.set(place.id, text);
    this.chat.hold(true);
    this.moves();
    if (link !== undefined) {
      this.chat.onPressLink?.(link.address);
      this.light({ from: { ...place, col: link.from }, to: { ...place, col: link.to } });
    }
    if (clicks > 1) this.mark(start);
    return "marking";
  }

  private released(isSamePlace: boolean): "opened" | "click" | "marking" {
    const link = this.press?.link;
    this.letGo();
    if (this.marked !== undefined) {
      if (this.shouldCopyOnSelect()) {
        this.copy();
      }
      return "marking";
    }
    if (link === undefined) return "click";
    this.litTimer = setTimeout(() => this.light(undefined), LIT_MS);
    if (!isSamePlace) return "marking";
    return this.chat.open?.(link) === true ? "opened" : "click";
  }

  private light(range: Range | undefined): void {
    clearTimeout(this.litTimer);
    if (range === undefined && this.lit === undefined) return;
    this.lit = range;
    this.chat.repaint();
  }

  /**
   * The button is up, or nobody will say so any more: the mouse was switched off, the pointer was in another pane when it
   * came up, a key was pressed. Without this the chat would stay where it is held, or run on at the edge.
   */
  letGo(): void {
    clearTimeout(this.restTimer);
    clearInterval(this.edge);
    this.edge = undefined;
    if (this.press === undefined) return;
    this.press = undefined;
    this.pointer = undefined;
    this.isCarried = false;
    this.chat.onPressLink?.(undefined);
    this.chat.hold(false);
  }

  /** The pointer has moved with the button down. */
  private moves(): void {
    clearTimeout(this.restTimer);
    this.chat.rests?.(false);
    this.restTimer = setTimeout(() => this.chat.rests?.(true), RESTS_MS);
  }

  /** The wheel while a button is held marks further; while the chat runs at the edge, it ends that. */
  wheel(): void {
    if (this.edge !== undefined) this.letGo();
    else this.isCarried = this.press !== undefined;
  }

  /** What one click stands for: the cell, its word, or its line. */
  private unitAt(point: TextPoint, clicks: number): Range {
    const rows = clicks > 1 ? this.chat.textOf(point.id) : undefined;
    if (rows === undefined) return { from: point, to: point };
    if (clicks === 2) {
      const word = wordAt(rows, point.row, point.col);
      return { from: { ...point, col: word.from }, to: { ...point, col: word.to } };
    }
    const line = lineAt(rows, point.row);
    return {
      from: { ...point, row: line.from, col: 0 },
      to: { ...point, row: line.to, col: Number.MAX_SAFE_INTEGER },
    };
  }

  private isBefore(a: TextPoint, b: TextPoint): boolean {
    const order = this.chat.order(a.id) - this.chat.order(b.id);
    return order !== 0 ? order < 0 : a.row !== b.row ? a.row < b.row : a.col < b.col;
  }

  /** The mark goes from where the button went down to where the pointer is now. */
  private follow(): void {
    if (this.press === undefined || this.pointer === undefined) return;
    const { top, rows } = this.chat.window();
    const row = this.pointer.line - top;
    const place = this.chat.pointAt(Math.min(Math.max(0, row), rows - 1));
    if (place === undefined) return;
    const { start, clicks } = this.press;
    const col = row < 0 ? 0 : row >= rows ? Number.MAX_SAFE_INTEGER : Math.max(0, this.pointer.col);
    const end = this.unitAt({ ...place, col }, clicks);
    this.mark({
      from: this.isBefore(end.from, start.from) ? end.from : start.from,
      to: this.isBefore(start.to, end.to) ? end.to : start.to,
    });
  }

  private mark(range: Range): void {
    this.marked = range;
    this.isLost = false;
    this.keepTexts();
    this.chat.repaint();
  }

  private keepTexts(): void {
    if (this.marked === undefined || this.press === undefined) return;
    const from = this.chat.order(this.marked.from.id);
    const to = this.chat.order(this.marked.to.id);
    for (const id of this.chat.drawn()) {
      const at = this.chat.order(id);
      const rows = at >= from && at <= to ? this.chat.textOf(id) : undefined;
      if (rows !== undefined) this.texts.set(id, rows);
    }
  }

  private scrollAtEdge(): void {
    const beyond = (): number => {
      const { top, rows } = this.chat.window();
      const row = (this.pointer?.line ?? top) - top;
      // No pointer gets above the first row of the terminal: there the first row is the edge.
      if (row === 0 && top === 0 && (this.press?.line ?? 0) > 0) return 1;
      return row < 0 ? -row : row >= rows ? rows - 1 - row : 0;
    };
    if (beyond() === 0) {
      clearInterval(this.edge);
      this.edge = undefined;
      return;
    }
    this.edge ??= setInterval(() => {
      const rows = beyond();
      this.isCarried = true;
      if (rows !== 0 && this.chat.scrollBy(Math.sign(rows) * Math.min(4, Math.abs(rows)))) return;
      clearInterval(this.edge);
      this.edge = undefined;
    }, EDGE_STEP_MS);
  }

  /**
   * Every new layout: the marked words, and the found ones, may stand in other rows of their message now. Returns by how many rows they have
   * moved in it, so that whoever places the chat can leave them where they were on the screen. 0 when they are not on it: then somebody reads
   * elsewhere.
   */
  stay(): number {
    const ends = (): readonly (TextPoint | undefined)[] => [
      this.marked?.to ?? this.press?.start.from,
      this.marked?.from,
      this.found?.to,
    ];
    const before = ends();
    const seen = before.findIndex((end) => end !== undefined && this.isInWindow(end));
    for (const id of new Set([
      this.marked?.from.id,
      this.marked?.to.id,
      this.press?.start.from.id,
    ]))
      if (id !== undefined) this.stayIn(id);
    if (this.found !== undefined) this.stayFound(this.found);
    const [old, now] = [before[seen], ends()[seen]];
    return old === undefined || now?.id !== old.id ? 0 : now.row - old.row;
  }

  private isInWindow(point: TextPoint): boolean {
    const first = this.chat.pointAt(0);
    const last = this.chat.pointAt(this.chat.window().rows - 1);
    return (
      first !== undefined &&
      last !== undefined &&
      !this.isBefore(point, { ...first, col: 0 }) &&
      !this.isBefore({ ...last, col: Number.MAX_SAFE_INTEGER }, point)
    );
  }

  /** After {@link stay}, when the chat stands where it will be painted. */
  placed(): void {
    if (!this.isCarried) return;
    this.isCarried = false;
    if (this.marked !== undefined && this.press !== undefined) this.follow();
  }

  private stayIn(id: string): void {
    const before = this.texts.get(id);
    if (before === undefined || this.isLost) return;
    const ranges = [this.marked, this.press?.start].filter((one) => one !== undefined);
    const rows = ranges
      .flatMap(({ from, to }) => [from, to])
      .filter((one) => one.id === id)
      .map(({ row }) => row);
    // A mark from one message to another needs only the rows of its two ends; what lies between is read when it is copied.
    const within = { from: Math.min(...rows), to: Math.max(...rows) };
    const seen = this.chat.textOf(id, within);
    if (seen === undefined || sameRows(before, seen, within.from, within.to)) return;
    const after = this.chat.textOf(id);
    if (after === undefined) return;
    const start = this.press?.start;
    if (this.press !== undefined && start?.from.id === id) {
      const isPoint = start.from.row === start.to.row && start.from.col === start.to.col;
      const now = isPoint
        ? (sameWords(before, { from: start.from }, after)?.from ??
          sameWords(before, { to: start.from }, after)?.to)
        : undefined;
      const range = isPoint ? undefined : this.inOtherRows(start, id, before, after);
      if (now !== undefined)
        this.press = { ...this.press, start: { from: { id, ...now }, to: { id, ...now } } };
      else if (range !== undefined) this.press = { ...this.press, start: range };
    }
    if (this.marked !== undefined) {
      const range = this.inOtherRows(this.marked, id, before, after);
      if (range === undefined) {
        this.isLost = !this.movedOn(before, id);
        // Whoever goes on marking begins where the pointer is now.
        const here = this.chat.pointAt((this.press?.line ?? 0) - this.chat.window().top);
        if (this.isLost && this.press !== undefined && here !== undefined)
          this.press = {
            ...this.press,
            start: { from: { ...here, col: this.press.col }, to: { ...here, col: this.press.col } },
          };
        return;
      }
      this.marked = range;
    }
    this.texts.set(id, after);
  }

  private inOtherRows(
    range: Range,
    id: string,
    before: DrawnRows,
    after: DrawnRows,
  ): Range | undefined {
    const [hasFrom, hasTo] = [range.from.id === id, range.to.id === id];
    if (!hasFrom && !hasTo) return range;
    const now = sameWords(
      before,
      { ...(hasFrom ? { from: range.from } : {}), ...(hasTo ? { to: range.to } : {}) },
      after,
    );
    if (now === undefined) return undefined;
    return {
      from: now.from === undefined ? range.from : { id, ...now.from },
      to: now.to === undefined ? range.to : { id, ...now.to },
    };
  }

  /** The words of the running answer can stand in a message of their own now, when a step has begun after them. */
  private movedOn(before: DrawnRows, id: string): boolean {
    const { marked } = this;
    if (marked === undefined || marked.from.id !== id || marked.to.id !== id) return false;
    for (const other of [...this.chat.drawn()].reverse()) {
      const text = other === id ? undefined : this.chat.textOf(other);
      const now = text === undefined ? undefined : sameWords(before, marked, text);
      if (text === undefined || now?.from === undefined || now.to === undefined) continue;
      this.marked = { from: { id: other, ...now.from }, to: { id: other, ...now.to } };
      if (this.press !== undefined)
        this.press = { ...this.press, start: { from: this.marked.from, to: this.marked.from } };
      this.texts.set(other, text);
      return true;
    }
    return false;
  }

  private stayFound({ from, to }: Range): void {
    const before = this.foundText;
    if (before === undefined || from.id !== to.id) return;
    const seen = this.chat.textOf(from.id, { from: from.row, to: to.row });
    if (seen === undefined || sameRows(before, seen, from.row, to.row)) return;
    const after = this.chat.textOf(from.id);
    const now = after === undefined ? undefined : sameWords(before, { from, to }, after);
    if (now?.from === undefined || now.to === undefined) {
      this.found = undefined; // other words stand in their rows
      this.chat.foundLost?.();
      return;
    }
    this.found = { from: { id: from.id, ...now.from }, to: { id: from.id, ...now.to } };
    this.foundText = after;
    this.chat.foundMoved?.(this.found.from, this.found.to);
  }

  /** The running answer became this message. */
  renamed(before: string, after: string): void {
    const point = (one: TextPoint): TextPoint => (one.id === before ? { ...one, id: after } : one);
    const range = (one: Range): Range => ({ from: point(one.from), to: point(one.to) });
    if (this.marked !== undefined) this.marked = range(this.marked);
    if (this.found !== undefined) this.found = range(this.found);
    if (this.lit !== undefined) this.lit = range(this.lit);
    if (this.press !== undefined) this.press = { ...this.press, start: range(this.press.start) };
    if (this.selectCursor !== undefined) this.selectCursor = point(this.selectCursor);
    if (this.selectAnchor !== undefined) this.selectAnchor = point(this.selectAnchor);
    const text = this.texts.get(before);
    if (text !== undefined) {
      this.texts.delete(before);
      this.texts.set(after, text);
    }
  }

  /** For Ctrl+C / Cmd+C: copies what is marked where it can be seen, and nothing that was marked long ago. */
  copySeen(): boolean {
    const { rows } = this.chat.window();
    return (
      Array.from({ length: rows }, (_, row) => this.marksIn(row)).some(
        (part) => part !== undefined,
      ) && this.copy()
    );
  }

  /** Copies what is marked with soft-wrap rejoining and decorative gutter stripping. False when nothing to copy. */
  private copy(): boolean {
    if (this.marked === undefined) return false;
    const text = this.selectedText();
    if (text.length === 0) return false;
    this.say(this.chat.copy(text));
    return true;
  }

  showFound(from: TextPoint | undefined, to: TextPoint | undefined): void {
    if (from === undefined && this.found === undefined) return;
    const { found } = this;
    this.found = from === undefined || to === undefined ? undefined : { from, to };
    // The same words once more: their rows count in the drawing in which they were found.
    const isSame =
      found !== undefined &&
      this.found !== undefined &&
      isSamePlace(found.from, this.found.from) &&
      isSamePlace(found.to, this.found.to);
    if (!isSame) this.foundText = from === undefined ? undefined : this.chat.textOf(from.id);
    this.chat.repaint();
  }

  /** The marked cells in a row of the window. */
  private marksIn(
    row: number,
    marked = this.marked,
  ): { readonly from: number; readonly to: number } | undefined {
    const place = this.chat.pointAt(row);
    if (marked === undefined || place === undefined || (this.isLost && marked === this.marked))
      return undefined;
    const { from, to } = marked;
    const begin = { ...place, col: 0 };
    const end = { ...place, col: Number.MAX_SAFE_INTEGER };
    if (this.isBefore(to, begin) || this.isBefore(end, from)) return undefined;
    return {
      from: this.isBefore(begin, from) ? from.col : 0,
      to: this.isBefore(to, end) ? to.col : Infinity,
    };
  }

  /** Words for the last row, the longest first: the first ones that have room stand there for a while. */
  say(words: readonly string[], forMs?: number): void {
    this.words = words;
    clearTimeout(this.wordTimer);
    this.wordTimer = setTimeout(
      () => {
        this.words = undefined;
        this.chat.repaint();
      },
      forMs ?? Math.max(COPIED_MS, (words[0]?.length ?? 0) * LETTER_MS),
    );
    this.chat.repaint();
  }

  clear(): void {
    this.letGo();
    this.light(undefined);
    if (this.selectKind !== "off") {
      this.exitSelectMode();
      return;
    }
    if (this.marked === undefined) return;
    this.marked = undefined;
    this.isLost = false;
    this.texts.clear();
    this.chat.repaint();
  }

  end(): void {
    clearTimeout(this.restTimer);
    clearInterval(this.edge);
    clearTimeout(this.wordTimer);
    clearTimeout(this.litTimer);
  }

  /** The painted screen as the terminal gets it, with what is marked in it. */
  paint(painted: string): string {
    const output = forTerminal(painted);
    const shown = this.marked ?? this.lit ?? this.found;
    if (shown === undefined && this.words === undefined) return output;
    const { top, rows } = this.chat.window();
    const lines = output.split("\n");
    if (shown !== undefined) {
      for (let row = 0; row < rows; row += 1) {
        const marks = this.marksIn(row, shown);
        const line = lines[top + row];
        if (marks !== undefined && line !== undefined)
          lines[top + row] = markCells(line, marks.from, marks.to);
      }
    }
    // Below the message box, in the last row there is: over the chat it would cover what was just marked.
    if (this.words !== undefined) {
      const { words } = this;
      const last = withWord(
        lines.at(-1)!,
        words,
        this.chat.columns(),
        bottomRowCount(lines.length, this.chat.columns()) === 1,
      );
      lines[lines.length - 1] = last;
      const said = words.find((word) => last.includes(word));
      if (said !== undefined) queueMicrotask(() => this.chat.said?.(said));
    }
    return lines.join("\n");
  }
}
