/** Rows of the team board as pieces of text, measured in terminal cells (pure). No row that leaves here is wider than asked. */
import { cellsAtMost } from "ink";
import { asCounted, followWideSigns } from "../cell-width.js";

/** What a piece says; the board turns it into a colour of the theme. The words say the same without it. */
export type Tone = "title" | "text" | "soft" | "need" | "held" | "bad" | "good" | "busy" | "line";

export interface Piece {
  readonly text: string;
  readonly tone?: Tone;
  readonly bold?: boolean;
}
export type Row = readonly Piece[];

const NARROW = /^[\x20-\x7e…“”·│├└─┬┴┯━▌›•●○✓✗■‖→≥▸–]*$/u;
const letters = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function cells(text: string): number {
  return NARROW.test(text) && asCounted(text) === text ? text.length : cellsAtMost(text);
}

/** `text` in at most `width` cells; what does not fit is `…` at the end. */
export function fit(text: string, width: number): string {
  if (width <= 0) return "";
  if (cells(text) <= width) return text;
  const room = width - cells("…");
  if (room < 0) return ".".repeat(width);
  let used = 0;
  let shown = "";
  for (const { segment } of letters.segment(text)) {
    const wide = cells(segment);
    if (used + wide > room) break;
    used += wide;
    shown += segment;
  }
  return `${shown.trimEnd()}…`;
}

/** A path in at most `width` cells: its end says more than its beginning. */
export function fitPath(path: string, width: number): string {
  if (cells(path) <= width) return path;
  const letters = Array.from(path);
  while (letters.length > 1 && cells(letters.join("")) > width - cells("…")) letters.shift();
  return `…${letters.join("")}`;
}

export function padEnd(text: string, width: number): string {
  const shown = fit(text, width);
  return shown + " ".repeat(Math.max(0, width - cells(shown)));
}

export function padStart(text: string, width: number): string {
  const shown = fit(text, width);
  return " ".repeat(Math.max(0, width - cells(shown))) + shown;
}

export function rowCells(row: Row): number {
  return row.reduce((sum, piece) => sum + cells(piece.text), 0);
}

/** `row` cut or filled to exactly `width` cells. */
export function fitRow(row: Row, width: number, fill = true): Row {
  const out: Piece[] = [];
  let left = width;
  for (const piece of row) {
    if (left <= 0) break;
    const text = fit(piece.text, left);
    if (text === "") continue;
    out.push(text === piece.text ? piece : { ...piece, text });
    left -= cells(text);
    if (text !== piece.text) break;
  }
  return fill && left > 0 ? [...out, { text: " ".repeat(left) }] : out;
}

/** `left` at the left edge and `right` at the right one; `left` is cut first. */
export function spread(left: Row, right: Row, width: number): Row {
  const rightCells = rowCells(right);
  if (rightCells === 0 || rightCells + 8 > width) return fitRow(left, width);
  return [...fitRow(left, width - rightCells - 1), { text: " " }, ...right];
}

/** The lines of `text` at `width` cells, broken at spaces; at most `most`, the last of them then ends with `…`. */
export function wrap(
  text: string,
  room: number,
  most = Number.POSITIVE_INFINITY,
): readonly string[] {
  const width = Math.max(2, room);
  if (most === Number.POSITIVE_INFINITY) return wrappedOnce(text, width);
  const lines = wrapped(text, width, most);
  if (lines.length <= most) return lines;
  const kept = lines.slice(0, most);
  kept[most - 1] = fit(`${kept[most - 1] ?? ""} …`, width);
  return kept;
}

/** The rows of long texts that were drawn last: a board draws the same message up to eight times a second. */
const drawn = new Map<string, { readonly width: number; readonly lines: readonly string[] }>();
const LONG_TEXT = 200;
const DRAWN_CHARS = 2_000_000;
let drawnChars = 0;
followWideSigns(() => {
  drawn.clear();
  drawnChars = 0;
});

function wrappedOnce(text: string, width: number): readonly string[] {
  if (text.length < LONG_TEXT) return wrapped(text, width, Number.POSITIVE_INFINITY);
  const known = drawn.get(text);
  if (known?.width === width) return known.lines;
  const lines = wrapped(text, width, Number.POSITIVE_INFINITY);
  if (drawn.delete(text)) drawnChars -= text.length;
  drawn.set(text, { width, lines });
  drawnChars += text.length;
  for (const oldest of drawn.keys()) {
    if (drawnChars <= DRAWN_CHARS || oldest === text) break;
    drawn.delete(oldest);
    drawnChars -= oldest.length;
  }
  return lines;
}

/** Walks `text` once; stops as soon as there are more lines than `most`. */
function wrapped(text: string, width: number, most: number): string[] {
  const lines: string[] = [];
  for (let from = 0; from <= text.length && lines.length <= most; ) {
    const at = text.indexOf("\n", from);
    const end = at === -1 ? text.length : at;
    wrapLine(text.slice(from, end), width, most, lines);
    from = end + 1;
  }
  return lines;
}

function wrapLine(line: string, width: number, most: number, lines: string[]): void {
  let current = "";
  let used = 0;
  for (const [, word = "", space = ""] of line.matchAll(/(\S*)(\s|$)/gu)) {
    if (word === "" && space === "") break;
    // A word that is much longer than the row is not measured, it is broken.
    const wide = word.length > width * 4 ? Number.POSITIVE_INFINITY : cells(word);
    if (used + wide > width) {
      if (current.trim() !== "") lines.push(current.trimEnd());
      current = "";
      used = 0;
    }
    if (wide <= width) {
      current += word + space;
      used += wide + cells(space);
      continue;
    }
    for (const piece of piecesOf(word, width)) {
      if (used > 0) lines.push(current);
      if (lines.length > most) return;
      current = piece.text;
      used = piece.cells;
    }
    current += space;
    used += cells(space);
  }
  lines.push(current.trimEnd());
}

/** `word` in pieces of at most `width` cells, no letter broken. */
function* piecesOf(word: string, width: number): Generator<{ text: string; cells: number }> {
  if (NARROW.test(word)) {
    for (let at = 0; at < word.length; at += width) {
      const text = word.slice(at, at + width);
      yield { text, cells: text.length };
    }
    return;
  }
  let text = "";
  let used = 0;
  for (const { segment } of letters.segment(word)) {
    const wide = cells(segment);
    if (used + wide > width && text !== "") {
      yield { text, cells: used };
      text = "";
      used = 0;
    }
    text += segment;
    used += wide;
  }
  yield { text, cells: used };
}
