import type { K1PaintFragment } from "../../decision-surface-envelope.js";
import { approvalTextLength, drawnApprovalText, sanitizeApprovalText } from "../../approval-visible-text.js";
import { mostCells } from "./approval-card-cells.js";
import { withHiddenKeys } from "../../hidden-keys.js";
import { styledCharsFromTokens, styledCharsToString, tokenize } from "@alcalzone/ansi-tokenize";
import wrapAnsi from "wrap-ansi";
import { laidOut } from "../../cell-width.js";
import { annotateDiffLines } from "../markdown-format.js";
import type { TuiApprovalDecision } from "../types.js";
import type { CardYes } from "../../types.js";
import { changedWords, SIGN_GAP, spanInPiece, type Span } from "./changed-words.js";
import { approvalAlwaysLine, approvalRunsLines } from "../../approval-runs-lines.js";

/**
 * The approval card's text layout, kept pure so the rules are testable without mounting Ink.
 *
 * F4 — the card used to hard-wrap every line at the panel width, character by character, so a
 * reviewer read `functio` / `n add(a, b)` and `rerun` / ` the test`: a command split mid-word is a
 * command that reads differently from the one that will run. Lines now wrap at word boundaries; a hard
 * cut survives only for a single token wider than the whole panel, where there is no boundary to honour.
 */

/** What one store may keep, in characters. A script of 20,000 rows takes about 3,000,000. */
const STORED_CHARACTERS = 4_000_000;

/**
 * Renderer results by text (not Unicode classifications), just as Ink's Output keeps them.
 *
 * A card lays out EVERY row of a change again for each tier, each fit and each redraw, and its clock redraws it all the
 * time. A store with room for fewer rows than the card has is emptied before a row is asked for the second time: at 128
 * entries one redraw of a page of 16 KB took 0.5 s, and a key showed only seconds later. So the bound is the text that
 * is kept, never the number of rows, and the card that closes lets go of all of it ({@link releaseApprovalRows}).
 */
function rendererStore<Value>(costOf: (value: Value) => number) {
  const kept = new Map<string, Value>();
  let characters = 0;
  const release = (): void => {
    kept.clear();
    characters = 0;
  };
  return {
    get: (key: string): Value | undefined => kept.get(key),
    set: (key: string, value: Value): void => {
      const cost = key.length + costOf(value);
      if (cost > STORED_CHARACTERS) return;
      if (characters + cost > STORED_CHARACTERS) release();
      kept.set(key, value);
      characters += cost;
    },
    release
  };
}
const unitWidths = rendererStore<number>(() => 16);
const lineWidths = rendererStore<number>(() => 16);
/** A row is a string of its own, also when it holds one character. */
const costOfRows = (rows: readonly string[]): number => rows.reduce((sum, row) => sum + row.length + 16, 16);

/** Lets go of every kept row. The card calls it when it closes: what it showed can be megabytes. */
export function releaseApprovalRows(): void {
  for (const store of [unitWidths, lineWidths, paintRowsCache, wordRowsCache]) store.release();
  lastDiffs = [];
}

/** Printable ASCII. Each character is a unit of its own with one cell, so such a line needs no tokenizer to be measured or cut. */
const PLAIN = /^[\x20-\x7e]*$/u;
/** Codes a tokenizer may take for a style, which has no cells. */
const CONTROL = /\p{Cc}/u;
function paintUnitWidth(value: string): number {
  const cached = unitWidths.get(value);
  if (cached !== undefined) return cached;
  // Never less than Ink's own measure, so Ink does not wrap a row of the card again.
  const width = mostCells(value);
  unitWidths.set(value, width);
  return width;
}

/** The exact dependencies Ink resolves, guarded by approval-sanitize-renderer-deps.test.tsx. Printable ASCII takes one cell each. */
export function approvalCellWidth(text: string): number {
  if (PLAIN.test(text)) return text.length;
  if (/^[ -~]*$/u.test(text)) return text.length; const cached = lineWidths.get(text);
  if (cached !== undefined) return cached;
  const width = styledCharsFromTokens(tokenize(text)).reduce(
    (width, character) => width + paintUnitWidth(character.value), 0);
  lineWidths.set(text, width);
  return width;
}

/** Ink's exact wrap-text function; the paint path below also applies the
 * renderer's widest-line condition and Output styled-character advances.
 */
export function wrapApprovalText(text: string, width: number): string[] {
  const cells = Math.max(1, Math.floor(width));
  return laidOut(text, (line) => wrapAnsi(line, cells, { hard: true, trim: false })).split("\n");
}

// Body word wrapping and Ink paint wrapping must split oversized units identically.
function approvalPaintUnits(line: string, columns: number) {
  return styledCharsFromTokens(tokenize(line)).flatMap((character) => {
    if (paintUnitWidth(character.value) <= columns) return [character];
    // A renderer grapheme may itself span many cells. Ask the renderer's hard
    // wrapper for its smallest breaks, then consume its tokenizer again. Never
    // substitute a code-point/grapheme implementation or a Unicode exception.
    const split = wrapApprovalText(styledCharsToString([character]), 1)
      .flatMap((piece) => styledCharsFromTokens(tokenize(piece)));
    // Some units really are indivisible. Keep those intact and fail closed;
    // refinement may neither lose bytes nor return the same oversized unit.
    return split.length > 1 && split.map((unit) => unit.value).join("") === character.value
      && split.every((unit) => paintUnitWidth(unit.value) < paintUnitWidth(character.value))
      ? split : [character];
  });
}

// Like Ink's Output caches, retain only bounded, reusable paint results. This
// avoids retokenizing the unchanged card for each gesture and each fit probe.
const paintRowsCache = rendererStore<readonly string[]>(costOfRows);

/**
 * Ink first wraps Text, then Output walks styledCharsFromTokens(tokenize(line))
 * and advances each paint unit by at most Math.max(1, cellsAtMost(character.value)).
 * Whole-string width can differ from that sum (for example repeated Hangul Jamo).
 * Split only at those renderer-owned units and PAINT these same rows, so neither
 * the plan nor the review ledger mistakes a physical continuation for one row.
 */
export function wrapApprovalPaint(text: string, width: number): string[] {
  const columns = Math.max(1, Math.floor(width));
  if (!text.includes("\n") && approvalCellWidth(text) <= columns) return [text];
  const key = `${columns}\n${text}`;
  const cached = paintRowsCache.get(key);
  if (cached !== undefined) return [...cached];
  const rows = text.split("\n").flatMap((line) => {
    if (approvalCellWidth(line) <= columns) return [line];
    // Ink's word wrap goes by string-width: where a row of it can take more cells than there are, wrap by those cells.
    const words = wrapApprovalText(line, columns);
    if (words.every((row) => approvalCellWidth(row) <= columns)) return words;
    const characters = approvalPaintUnits(line, columns);
    const result: string[] = [];
    let start = 0;
    let used = 0;
    let word = false;
    let space = { end: 0, used: 0 }; // the last space after a word of this row
    const wordFitsRow = (from: number): boolean => { // a word wider than a whole row starts where it is
      const end = characters.findIndex((character, index) => index >= from && character.value === " ");
      const cells = characters.slice(from, end < 0 ? undefined : end).reduce((sum, { value }) => sum + paintUnitWidth(value), 0);
      return cells <= columns;
    };
    for (const [index, character] of characters.entries()) {
      const cells = paintUnitWidth(character.value);
      if (index > start && used + cells > columns) {
        const cut = space.end > start && character.value !== " " && wordFitsRow(space.end) ? space : { end: index, used };
        result.push(styledCharsToString(characters.slice(start, cut.end)));
        start = cut.end;
        used -= cut.used;
        word = start < index;
      }
      used += cells;
      if (character.value !== " ") word = true;
      else if (word) space = { end: index + 1, used };
    }
    result.push(styledCharsToString(characters.slice(start)));
    return result;
  });
  // An indivisible paint unit wider than the viewport is retained, never clipped;
  // the common width-fit guard refuses every grant in that case.
  paintRowsCache.set(key, rows);
  return [...rows];
}

/** What a person typed on a card, on one row that keeps its end, with the cursor. */
export function approvalTypedRow(line: string, columns: number): string {
  const units = approvalPaintUnits(drawnApprovalText(sanitizeApprovalText(withHiddenKeys(line).replace(/\s+/gu, " "))), columns);
  let from = units.length;
  let used = 0;
  while (from > 0 && used + paintUnitWidth(units[from - 1]!.value) <= columns - 4) {
    from -= 1;
    used += paintUnitWidth(units[from]!.value);
  }
  return `› ${from > 0 ? "…" : ""}${units.slice(from).map(({ value }) => value).join("")}▍`;
}

const wordRowsCache = rendererStore<readonly string[]>(costOfRows);

/** Greedy body word wrap: consume break spaces, but measure and split Ink paint units. */
export function wrapWords(line: string, width: number): string[] {
  const columns = Math.max(1, Math.floor(width));
  // A code point takes one cell or more and is one or two long in a string, so such a line is too long without being measured.
  if ((line.length <= 2 * columns || CONTROL.test(line)) && approvalCellWidth(line) <= columns) return [line];
  const key = `${columns}\n${line}`;
  let rows = wordRowsCache.get(key);
  if (rows === undefined) {
    rows = PLAIN.test(line) ? plainWordRows(line, columns) : wordRows(line, columns);
    wordRowsCache.set(key, rows);
  }
  return [...rows];
}

/** {@link wordRows} for a {@link PLAIN} line: the same cuts, found in the string itself. */
function plainWordRows(line: string, columns: number): string[] {
  const rows: string[] = [];
  let start = 0;
  while (line.length - start > columns) {
    const end = start + columns;
    // The row, and the character behind it: a space there ends the row too.
    const row = line.slice(start, end + 1);
    const space = row.lastIndexOf(" ");
    const word = row.search(/[^ ]/u);
    let next = start + space;
    while (line[next] === " ") next += 1;
    let after = next;
    while (after < line.length && line[after] !== " " && after - next <= columns) after += 1;
    if (space > word && word >= 0 && (next >= end || after - next <= columns)) {
      rows.push(row.slice(0, space).trimEnd());
      start = next;
    } else {
      rows.push(line.slice(start, end));
      start = end;
    }
  }
  if (start < line.length) rows.push(line.slice(start));
  return rows;
}

function wordRows(line: string, columns: number): string[] {
  const characters = approvalPaintUnits(line, columns);
  const rows: string[] = [];
  /** Whether the word after `space` has begun by `end` and is wider than a row: it is cut in any case, so it starts here. */
  const continuesHere = (space: number, end: number): boolean => {
    let index = space;
    while (characters[index]?.value === " ") index += 1;
    if (index >= end) return false;
    let cells = 0;
    for (; index < characters.length && characters[index]!.value !== " " && cells <= columns; index += 1)
      cells += paintUnitWidth(characters[index]!.value);
    return cells > columns;
  };
  let start = 0;
  while (start < characters.length) {
    let end = start;
    let used = 0;
    let space = -1;
    let content = false;
    while (end < characters.length) {
      const character = characters[end]!;
      // A space immediately after a full row is consumed too. Leading indentation
      // is not a word boundary: keep it until the token itself needs a hard cut.
      if (character.value === " " && content) space = end;
      const cells = paintUnitWidth(character.value);
      if (used + cells > columns) break;
      content ||= character.value !== " ";
      used += cells;
      end += 1;
    }
    if (end === characters.length) {
      rows.push(styledCharsToString(characters.slice(start)));
      break;
    }
    if (space > start && !continuesHere(space, end)) {
      let last = space;
      while (last > start && characters[last - 1]!.value === " ") last -= 1;
      rows.push(styledCharsToString(characters.slice(start, last)));
      start = space;
      while (start < characters.length && characters[start]!.value === " ") start += 1;
    } else {
      // An indivisible oversized unit remains intact; the common fit guard denies
      // grants rather than clipping it or claiming it occupied fewer paint cells.
      end = Math.max(start + 1, end);
      rows.push(styledCharsToString(characters.slice(start, end)));
      start = end;
    }
  }
  return rows;
}

/**
 * The UTF-8 bytes of `command` that the first `rows` of its layout ({@link wrapWords} of each of its lines) show: the
 * command up to the end of the last shown row, the spaces and line breaks a wrap consumed between shown rows included
 * (PPOLL-SANDBOX-b, lead ruling 226: what the card leaves out is the rest, counted in bytes).
 * The rows show tabs and hidden characters as {@link drawnApprovalText} does; each still counts as the bytes it is.
 */
export function shownCommandBytes(command: string, rows: readonly string[]): number {
  const text = drawnApprovalText(command);
  let at = 0;
  for (const row of rows) {
    const found = text.indexOf(row, at);
    if (found < 0) break;
    at = found + row.length;
  }
  return Buffer.byteLength(command.slice(0, approvalTextLength(command, at)), "utf8");
}

/** How one line of a diff body is painted. */
export type ApprovalDetailTone = "add" | "del" | "hunk" | "note" | "plain";

export interface ApprovalDetailRow {
  readonly sourceFragments?: readonly K1PaintFragment[];
  readonly text: string;
  readonly tone: ApprovalDetailTone;
  /** The number of the line in its file: the new one, or the old one of a line that goes. */
  readonly number?: number;
  /** The columns of the numbers in this change; none where no number is drawn. */
  readonly digits?: number;
  /** The rest of a line that is longer than the card. */
  readonly goesOn?: true;
  /** The words of this row that are different from the line before or after it. */
  readonly changed?: Span;
  /** Where several new files stand one behind the other: the one that the row belongs to. Its name is a row of its own, in the tone `hunk`. */
  readonly file?: string;
  /** On the first row of a comparison: how many lines it adds and takes out. Drawn as the name of the file with them. */
  readonly counts?: { readonly added: number; readonly removed: number };
}

/** The tone of a diff line, read from its first character(s). */
export function diffLineTone(line: string): ApprovalDetailTone {
  if (line.startsWith("@@") || line.startsWith("…")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  if (line.startsWith("!")) return "note";
  return "plain";
}

/**
 * Lay a detail body out as rows. For a diff, every wrapped piece keeps its source line's tone — a long
 * `+` line that wraps must not read as context on its second row.
 */
export function layoutDetailRows(detail: string, width: number, diff: boolean, lossless = false): readonly ApprovalDetailRow[] {
  if (diff) return diffLines(detail, width).all;
  return detail.split("\n").flatMap((line) =>
    (lossless ? wrapNumberedLossless(line, width) : wrapWords(line, width)).map((text) => ({ text, tone: "plain" as const })));
}

const count = (lines: readonly string[], sign: string): number => lines.filter((line) => line.startsWith(sign)).length;

/** The room that the line numbers of this change get on a card of this width. */
export function diffNumberDigits(detail: string, width: number): number {
  return diffLines(detail, width).digits;
}

/** The line in front of a new file; with its name where several stand on one card (several-new-files.ts). */
const NEW_FILE = /^@@ new file (?:(.+) )?· ([\d,]+ lines?) @@$/u;

/** The number that each line of a preview has in its file, as far as the preview says it. */
function numbersOf(lines: readonly string[]): readonly (number | undefined)[] {
  if (NEW_FILE.test(lines[0]!)) {
    // Each file begins with 1. Its own lines have a sign in front, so none of them can begin another one.
    let last = 0;
    return lines.map((line) => {
      last = line.startsWith("+") ? last + 1 : 0;
      return last === 0 ? undefined : last;
    });
  }
  return annotateDiffLines(lines).map(({ newNo, oldNo }) => newNo ?? oldNo);
}

/** A numbered row of an orchestration-script card: `   1 │ ` and the escaped text (orchestration-script-card.ts). */
const NUMBERED_ROW = /^ *\d+ │ /u;

/**
 * the orchestration-script card wraps its numbered rows losslessly: a hard wrap at the column limit that keeps
 * every character, leading, trailing and repeated spaces included, so the rows read back to the exact escaped text.
 * Each continuation row starts with the gutter of its line with the number blanked (`     │ `), so a wrap reads
 * differently from a new line. Rows without a gutter (the card's header) keep {@link wrapWords}.
 */
export function wrapNumberedLossless(line: string, width: number): string[] {
  const columns = Math.max(1, Math.floor(width));
  const gutter = NUMBERED_ROW.exec(line)?.[0];
  if (gutter === undefined) return wrapWords(line, width);
  if (approvalCellWidth(line) <= columns) return [line];
  const continuation = gutter.replace(/\d/gu, " ");
  // A gutter wider than the panel leaves one cell per row; the common fit guard then refuses every grant.
  const room = Math.max(1, columns - approvalCellWidth(gutter));
  const characters = approvalPaintUnits(line.slice(gutter.length), room);
  const rows: string[] = [];
  let start = 0;
  let used = 0;
  for (const [index, character] of characters.entries()) {
    const cells = paintUnitWidth(character.value);
    if (index > start && used + cells > room) {
      rows.push(`${rows.length === 0 ? gutter : continuation}${styledCharsToString(characters.slice(start, index))}`);
      start = index;
      used = 0;
    }
    used += cells;
  }
  rows.push(`${rows.length === 0 ? gutter : continuation}${styledCharsToString(characters.slice(start))}`);
  return rows;
}

/** What the card shows of a diff that is taller than its room, and what it hid. */
export interface ApprovalDiffWindow {
  /**
   * The rows on the card, in file order; a `⋯` row marks context lines left out between two kept ones. When
   * the approval's own preview was cut, its `… +N more diff lines` row is always the last one.
   */
  readonly rows: readonly ApprovalDetailRow[];
  /** Wrapped rows of the preview that are not on the card (`v` shows them). */
  readonly hiddenRows: number;
  /** Changed (`+`/`-`) and note (`!`) lines of the preview that are not on the card. */
  readonly hiddenChanged: number;
  /**
   * Diff lines past the approval's own preview (its closing `… +N more diff lines`): on no card and not
   * under `v` either. 0 means the preview carries the whole change.
   */
  readonly notPreviewed: number;
}

/** The closing line of a preview the gate cut at its line cap (approval-edit-preview.ts `capLines`). */
const PREVIEW_CAP_LINE = /^… \+(\d+) more diff lines$/u;

/**
 * X06 — a preview carries at most 80 diff lines and closes with `… +N more diff lines`. Split that line off:
 * it is not part of the diff the card fits, and it must stay on the card (it is the only thing that says the
 * change is longer than what anyone can review here).
 */
export function splitApprovalPreviewCap(detail: string): { readonly body: string; readonly capLine: string | undefined; readonly notPreviewed: number } {
  const cut = detail.lastIndexOf("\n");
  const last = detail.slice(cut + 1);
  const match = PREVIEW_CAP_LINE.exec(last);
  if (match === null || cut < 0) {
    return { body: detail, capLine: undefined, notPreviewed: 0 };
  }
  return { body: detail.slice(0, cut), capLine: last, notPreviewed: Number(match[1]) };
}

/** A diff line the reviewer must see before context: a change, or a note about the change. */
function isChangeTone(tone: ApprovalDetailTone): boolean {
  return tone === "add" || tone === "del" || tone === "note";
}

/** The row that stands for context lines left out between two rows the card keeps. */
export const APPROVAL_DIFF_GAP_ROW: ApprovalDetailRow = { text: "⋯", tone: "hunk" };

interface DiffLines {
  readonly lines: readonly { readonly tone: ApprovalDetailTone; readonly rows: readonly ApprovalDetailRow[] }[];
  readonly all: readonly ApprovalDetailRow[];
  /** The digits of the largest line number; 0 where no number is known or the card is too narrow for them. */
  readonly digits: number;
}
/** Below this width the columns of the numbers are needed for the text. */
const NUMBERS_FROM = 44;
/** A line of the file, with its sign. */
const SIGNED = /^[+ -]/u;
/** The changes that were laid out last: each tier of a card and each redraw ask for the same ones, whole and as a beginning. */
let lastDiffs: readonly (DiffLines & { readonly body: string; readonly width: number })[] = [];

function diffLines(body: string, width: number): DiffLines {
  const known = lastDiffs.find((one) => one.width === width && one.body === body);
  if (known !== undefined) return known;
  const texts = body.split("\n");
  const numbers = numbersOf(texts);
  const different = changedWords(texts);
  let file: { readonly file: string } | undefined;
  const widest = numbers.reduce<number>((most, number) => Math.max(most, number ?? 0), 0);
  const digits = widest === 0 || width < NUMBERS_FROM ? 0 : String(widest).length;
  /** What stands before the text of a line: its number, its sign, and the blanks behind them. The rest of a long line begins there too. */
  const before = digits === 0 ? 1 : digits + 2 + SIGN_GAP;
  const lines = texts.map((line, at) => {
    const [, named, long] = NEW_FILE.exec(line) ?? [];
    if (named !== undefined) file = { file: named };
    const text = named === undefined ? line : `${named}  New file, ${long}`;
    const tone = named === undefined ? diffLineTone(line) : "hunk";
    const lineNumber = numbers[at];
    const number = lineNumber === undefined || digits === 0 ? {} : { number: lineNumber };
    const room = digits === 0 ? {} : { digits };
    const counts = at > 0 || !/^@@ -\d/u.test(text) ? {} : { counts: { added: count(texts, "+"), removed: count(texts, "-") } };
    let read = 0;
    const pieces = !SIGNED.test(text) ? wrapWords(text, width)
      : wrapWords(text.slice(1), Math.max(1, width - before)).map((piece, index) => (index === 0 ? `${text[0]!}${piece}` : piece));
    // An empty row between two files. The first one has the room of the card above it.
    const gap: readonly ApprovalDetailRow[] = named === undefined || at === 0 ? [] : [{ text: "", tone, ...file }];
    return { tone, rows: [...gap, ...pieces.map((piece, index): ApprovalDetailRow => {
      const from = text.indexOf(piece, read);
      if (from >= 0) read = from + piece.length;
      const span = from < 0 ? undefined : spanInPiece(different[at], from, piece.length);
      const changed = span === undefined ? {} : { changed: span };
      return index === 0 ? { text: piece, tone, ...room, ...number, ...counts, ...changed, ...file } : { text: piece, tone, ...room, goesOn: true, ...changed, ...file };
    })] };
  });
  const all = lines.flatMap((line) => line.rows);
  const laid = { body, width, lines, all, digits };
  lastDiffs = [laid, ...lastDiffs.slice(0, 3)];
  return laid;
}

/**
 * X06 (PAR-04, LOOP-11) — fit a diff into `budget` rows, CHANGED LINES FIRST. The card used to show the
 * first rows of the diff, so a hunk's leading context used up the room: at 60x20 the `-status` / `+status`
 * lines of a one-line edit were not on the card at all, and Enter approved it. Now:
 *
 * - a diff that fits is shown whole;
 * - otherwise hunk headers and every `+`/`-`/`!` line are kept, with as much context around each change
 *   as still fits (3 lines, then 2, 1, 0), a `⋯` row where context between two kept rows was left out, and
 *   the actual wrapped disclosure (counted in `budget`) saying what was hidden;
 * - when even the changes alone do not fit, the first ones are kept (a `⋯` between two that context
 *   separated) and `hiddenChanged` says how many were not (the card then says so, and a yes waits for `v`);
 * - a preview the gate cut at 80 lines keeps its closing `… +N more diff lines` row on the card in every
 *   case, counted in `budget`, and `notPreviewed` carries N (then no yes is taken).
 */
export function fitApprovalDiff(
  detail: string, width: number, budget: number, viewKey = true,
  hiddenLine: (window: ApprovalDiffWindow, viewKey: boolean) => string | undefined = approvalDiffHiddenLine
): ApprovalDiffWindow {
  const preview = splitApprovalPreviewCap(detail);
  const notPreviewed = preview.notPreviewed;
  const capRows: ApprovalDetailRow[] = preview.capLine !== undefined
    ? wrapWords(preview.capLine, width).map((text) => ({ text, tone: "note" as const }))
    : [];
  const { lines, all } = diffLines(preview.body, width);
  const room = Math.max(1, Math.floor(budget));
  if (all.length + capRows.length <= room) {
    return { rows: [...all, ...capRows], hiddenRows: 0, hiddenChanged: 0, notPreviewed };
  }
  const changedLines = lines.filter((line) => isChangeTone(line.tone)).length;
  const windowFor = (rows: readonly ApprovalDetailRow[], hiddenChanged: number): ApprovalDiffWindow => ({
    rows: [...rows, ...capRows],
    hiddenRows: all.length - rows.filter((row) => row !== APPROVAL_DIFF_GAP_ROW).length,
    hiddenChanged, notPreviewed
  });
  const fits = (window: ApprovalDiffWindow): boolean => {
    if (window.rows.length > room) return false; // every row takes at least one
    const disclosure = hiddenLine(window, viewKey);
    return window.rows.reduce((count, row) => count + wrapApprovalPaint(row.text || " ", width).length, 0)
      + (disclosure === undefined ? 0 : wrapApprovalPaint(disclosure, width).length) <= room;
  };
  // Distance (in lines, inside one hunk) from each line to the nearest change: one pass each way, since a
  // scan out from every change is quadratic on a long all-added file.
  const distance = lines.map(() => Number.POSITIVE_INFINITY);
  const indexes = [...lines.keys()];
  for (const direction of [indexes, [...indexes].reverse()]) {
    let away = Number.POSITIVE_INFINITY;
    for (const index of direction) {
      const { tone } = lines[index]!;
      away = tone === "hunk" ? Number.POSITIVE_INFINITY : isChangeTone(tone) ? 0 : away + 1;
      distance[index] = Math.min(distance[index]!, away);
    }
  }
  const assemble = (keep: (index: number) => boolean): ApprovalDetailRow[] => {
    const rows: ApprovalDetailRow[] = [];
    let last = -1;
    lines.forEach((line, index) => {
      if (!keep(index)) return;
      if (last >= 0 && index > last + 1 && line.tone !== "hunk" && !lines.slice(last + 1, index).some((skipped) => skipped.tone === "hunk")) {
        rows.push(APPROVAL_DIFF_GAP_ROW);
      }
      for (const row of line.rows) rows.push(row); // one very long line can have more rows than one call takes
      last = index;
    });
    return rows;
  };
  for (const reach of changedLines > room ? [] : [3, 2, 1, 0]) {
    const rows = assemble((index) => lines[index]!.tone === "hunk" || distance[index]! <= reach);
    const window = windowFor(rows, 0);
    if (fits(window)) return window;
  }
  // The changes alone are taller than the room: keep the first ones, in order, headers with them, and a ⋯
  // between two changes that context separated (the hunk's own leading context goes unmarked here).
  const rows: ApprovalDetailRow[] = [];
  let shownChanged = 0;
  let last = -1;
  for (const [index, line] of lines.entries()) {
    if (line.tone !== "hunk" && !isChangeTone(line.tone)) continue;
    const gap = last >= 0 && lines[last]!.tone !== "hunk" && index > last + 1 && line.tone !== "hunk";
    const candidate = [...rows, ...(gap ? [APPROVAL_DIFF_GAP_ROW] : []), ...line.rows];
    const nextChanged = shownChanged + (isChangeTone(line.tone) ? 1 : 0);
    if (!fits(windowFor(candidate, changedLines - nextChanged))) break;
    rows.push(...(gap ? [APPROVAL_DIFF_GAP_ROW] : []), ...line.rows);
    shownChanged = nextChanged;
    last = index;
  }
  return windowFor(rows, changedLines - shownChanged);
}

/** The row under a trimmed diff: changed lines hidden come first, then context; `v` opens the previewed diff. */
export function approvalDiffHiddenLine(window: ApprovalDiffWindow, viewKey: boolean): string | undefined {
  const view = viewKey ? " — v to view" : "";
  if (window.hiddenChanged > 0) {
    return `+${window.hiddenChanged} changed line${window.hiddenChanged === 1 ? "" : "s"} hidden${view}`;
  }
  if (window.hiddenRows > 0) {
    return `… +${window.hiddenRows} context line${window.hiddenRows === 1 ? "" : "s"} hidden${view}`;
  }
  return undefined;
}

/** Card kinds the overlay renders differently; anything else is a command line. */
export type ApprovalCardKind = "orchestration" | "file_edit" | "orchestration-script" | "orchestration-script-refusal" | "paid-route" | "tool-call" | "command";

export function approvalCardKind(kind: string | undefined, allowedDecisions?: readonly string[]): ApprovalCardKind {
  // A script card that offers deny only is a refusal: the gate found the script cannot run, so no approve key exists.
  if (kind === "orchestration-script" && allowedDecisions?.length === 1 && allowedDecisions[0] === "deny") return "orchestration-script-refusal";
  return kind === "orchestration" || kind === "file_edit" || kind === "orchestration-script" || kind === "paid-route" || kind === "tool-call" ? kind : "command";
}

/** The headline — what Omega wants, in words, before the factor gloss. */
export function approvalHeadline(kind: ApprovalCardKind): string {
  switch (kind) {
    case "orchestration":
      return "⚠ Omega wants to split this into several tasks";
    case "file_edit":
      return "⚠ Omega wants to change a file";
    case "orchestration-script":
      return "⚠ Omega wants to run an orchestration script";
    case "orchestration-script-refusal":
      return "⚠ Omega will not run this orchestration script";
    case "paid-route":
      return "⚠ Omega wants to move this chat to a paid route";
    default:
      return "⚠ Omega wants to run this command";
  }
}

/** The task on a card about helpers, without Omega's own words in front of it: the headline says them in plain ones. */
export function approvalTaskOnly(command: string): string {
  return command.replace(
    /^(?:Plan and run this as a task tree|Plan this as a task tree and start its background lanes|Delegate this to a team of (?:\d+ )?agents): /u,
    ""
  );
}

/** The headline of a card that knows the folder: what Omega wants to do, and where. */
export function approvalHeadlineIn(kind: ApprovalCardKind, yes: CardYes): string {
  const wants = yes.title ?? (kind === "file_edit" ? "change a file" : "run a command");
  const place = yes.place === undefined ? "" : ` in ${yes.place}`;
  return yes.typed === true ? `⚠ You are about to run this${place}` : `⚠ ${yes.who === undefined ? "Omega wants" : `${yes.who} want`} to ${wants}${place}`;
}

/** The lines under the headline: what the command runs, why it is asked about, and what a yes for the chat would mean here. */
export function approvalYesLines(yes: CardYes): readonly string[] {
  return [
    ...approvalRunsLines(yes),
    ...(yes.always !== undefined ? [approvalAlwaysLine(yes)] : yes.warns !== undefined ? [yes.warns] : []),
    ...(yes.because !== undefined ? [`Omega asks because ${yes.because}.`] : []),
    ...(yes.again !== undefined ? (yes.beware ?? []) : [])
  ];
}

/** An option in plain words. `short` is for the lines that name a choice in passing, `brief` for a terminal with few rows. */
export function approvalYesLabel(option: TuiApprovalDecision, yes: CardYes, size: "whole" | "brief" | "short" = "whole"): string {
  if (option === "deny") return "no";
  if (option === "once") return size === "short" ? "yes" : (yes.once ?? "yes");
  if (option === "session" && yes.onlySome !== undefined) return yes.onlySome;
  if (option === "session" && yes.forMessage === true) return "yes, for this message";
  if (size === "short") return option === "session" ? "yes, for this chat" : "yes, and keep it";
  if (size === "brief") {
    const isUntilClosed = yes.again === undefined || yes.again.includes(UNTIL_CLOSED);
    return option === "session" ? `${isUntilClosed ? UNTIL_CLOSED : "in this chat"}: ${yes.brief ?? "the same"}` : "and keep it";
  }
  if (option === "session") return `yes, and ${yes.again ?? `don't ask again for this ${UNTIL_CLOSED}`}`;
  return yes.lasting === undefined ? "yes, also after I close Omega" : `yes, always for ${yes.lasting}, also after I close Omega`;
}

/** The line under the choices: what the answer for the chat covers besides, whatever is marked, so it is read before a key is pressed. */
export function approvalYesGloss(option: TuiApprovalDecision, yes: CardYes): string {
  if (option === "always") return `${yes.lasting === undefined ? (yes.note ?? "It covers exactly this command.") : "It covers the very same call only."} It is kept until you take it back with /permissions; press Enter twice.`;
  if (yes.again !== undefined && yes.note !== undefined) return yes.note;
  if (option !== "deny") return "this time only";
  return yes.typed === true ? "nothing runs" : "nothing runs, and Omega looks for another way";
}

/** The small label above the card's main line. */
export function approvalBodyLabel(kind: ApprovalCardKind): string {
  switch (kind) {
    case "orchestration":
      return "plan";
    case "file_edit":
      return "file";
    case "orchestration-script":
    case "orchestration-script-refusal":
      return "tool";
    case "paid-route":
      return "switch";
    default:
      return "command";
  }
}

/** The small label above the card's detail body: the diff of an edit, the script of an orchestration script. */
export function approvalDetailLabel(kind: ApprovalCardKind): string {
  return kind === "file_edit" ? "diff" : kind === "orchestration-script" ? "script" : kind === "orchestration-script-refusal" ? "why" : "detail";
}

/**
 * "session" means different grants on different cards, and the gloss must say which: on a command it
 * registers that exact command; on an orchestration card it stops the orchestration prompt for the
 * session (the lanes' own edits and commands stay behind the approval gate). Returns `undefined` to keep
 * the default copy.
 */
export function approvalKindGloss(kind: ApprovalCardKind, option: TuiApprovalDecision): string | undefined {
  if (kind === "orchestration-script-refusal") return option === "deny" ? "closes this card · nothing runs (⏎ or Esc)" : undefined;
  // Approving once moves every later message too, so the default "run it just this time" would be untrue here.
  if (kind === "paid-route") return option === "deny" ? "stay on the subscription; this message stops here (Esc)" : "send this message and every later one to the paid route"; if (kind === "tool-call" && option === "session") return "run it, and allow this exact call (same tool, same arguments) until you close Omega or clear the chat";
  if (kind === "orchestration" && option === "session") {
    return "run it, and stop asking before it splits work into tasks and starts agents for them until you close Omega — the agents' file edits and shell commands stay behind the approval gate";
  }
  if (kind === "file_edit" && option === "session") {
    return "make this change, then stop asking about edits, new files and renames in this folder until you start a new chat or close Omega; deletes and shell commands still ask, /mode default asks again";
  }
  return approvalScriptGloss(kind, option);
}

/**
 * X07 (LOOP-12, PAR-16) — the name an option goes by on this card. On a file-edit card `session` is not
 * "this exact command": it covers the edits in a folder, so its pill says so.
 */
export function approvalOptionLabel(kind: ApprovalCardKind, option: TuiApprovalDecision): string | undefined {
  if (kind === "paid-route" && option === "once") return "switch";
  return kind === "file_edit" && option === "session" ? "allow edits this session" : undefined;
}

/** The tip line under the footer, or `undefined` for none. */
export function approvalTip(kind: ApprovalCardKind, offersAlways: boolean, offersSession = false): string | undefined {
  switch (kind) {
    case "orchestration-script-refusal":
    case "paid-route":
    case "orchestration":
      return undefined;
    case "orchestration-script":
      // Once is held until every line of the script was on screen.
      return "tip: once needs every line seen (v) · covers this exact script; a changed script asks again";
    case "file_edit":
      return offersSession
        ? "tip: 2 or ⇧⇥ allows edits in this folder for the rest of this chat"
        : "tip: /mode auto-edit stops file-edit prompts after this";
    default:
      // M10K-010 — command/delete cards must never suggest `/mode auto-edit` (which only affects
      // file-edit prompts, and is nonsensical on a shell `rm` card inside full-access mode).
      return offersAlways
        ? "tip: /mode sets what Omega may do without asking · /permissions rules reviews saved always-rules"
        : undefined;
  }
}

/**
 * the line under the pills on an orchestration-script card. The card opens on deny, so the deny line says
 * what Enter does there and the key path to once; the once line says what once covers. Approval is bound to the
 * script's exact bytes (the gate offers no session grant for scripts), so a changed or new script raises a new card.
 */
export function approvalScriptGloss(kind: ApprovalCardKind, option: TuiApprovalDecision): string | undefined {
  if (kind !== "orchestration-script") return undefined;
  if (option === "deny") return "runs nothing (⏎ or Esc) · tab then ⏎ runs it once";
  if (option === "once") return "run this exact script one time · a changed or new script asks again";
  return undefined;
}
import { UNTIL_CLOSED } from "../../kept-families.js";
