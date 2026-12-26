/**
 * How many terminal cells a text takes: the one measure for everything the chat cuts, pads or places by hand.
 *
 * Terminals do not agree about signs that join a letter. In Hindi, Tamil and the other scripts of India, tmux and iTerm2
 * give a vowel sign that stands beside its letter a cell of its own, where `string-width` counts letter and signs as one.
 * This is the same rule as `cellsAtMost` of our Ink patch, which wraps and writes the rows: the most that a terminal in
 * use takes. Counted lower, a row runs over the edge of the window or the frame of a card; counted higher, there is a
 * little more room. It stands here a second time because the line chat and `omega -p` must not load Ink; a test keeps the
 * two the same. Cards count higher still, see approval-card-cells.ts.
 */
import { tokenize } from "@alcalzone/ansi-tokenize";
import stringWidth from "string-width";

const PLAIN = /^[\x20-\x7e]*$/u;
const ESCAPES = /[\u001b\u009b]/u;
const MAY_VARY = /[\u00AD\p{M}\p{Cf}\p{Emoji_Modifier}\u0E33\u0EB3]/u;
const SPACING_MARK = /^[\u00AD\p{Mc}]$/u;
const LETTERS = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Letters and short texts measured so far: a table or a long line asks for the same ones again and again. Emptied when full. */
const known = new Map<string, number>();
const MOST_KNOWN = 5_000;
const SHORT = 64;

function remembered(text: string, measure: (text: string) => number): number {
  if (text.length > SHORT) return measure(text);
  let cells = known.get(text);
  if (cells === undefined) {
    cells = measure(text);
    if (known.size >= MOST_KNOWN) known.clear();
    known.set(text, cells);
  }
  return cells;
}

function measureLetter(letter: string): number {
  const joined = stringWidth(letter);
  if (!MAY_VARY.test(letter)) return joined;
  let apart = 0;
  for (const character of letter)
    apart += SPACING_MARK.test(character) ? 1 : stringWidth(character);
  return Math.max(1, apart, joined);
}

function measureText(text: string): number {
  // Ink gives every letter of a text whose width can differ at least one cell.
  const least = MAY_VARY.test(text) ? 1 : 0;
  let cells = 0;
  if (ESCAPES.test(text)) {
    if (least === 0) return stringWidth(text);
    for (const token of tokenize(text))
      if (token.type === "char") cells += Math.max(1, remembered(token.value, measureLetter));
    return cells;
  }
  for (const { segment } of LETTERS.segment(text))
    cells += Math.max(least, remembered(segment, measureLetter));
  return cells;
}

/** Cells of one line of text; escape sequences take none. */
export function cellWidth(text: string): number {
  return PLAIN.test(text) ? text.length : remembered(text, measureText);
}

/** The letters of a text as a person sees them: a cut between two of them tears none apart. */
export function lettersOf(text: string): string[] {
  return PLAIN.test(text)
    ? text.split("")
    : Array.from(LETTERS.segment(text), ({ segment }) => segment);
}

/** The beginning of `text` that takes at most `cells`. */
export function headOf(text: string, cells: number): string {
  let used = 0;
  let head = "";
  for (const { segment } of LETTERS.segment(text)) {
    used += cellWidth(segment);
    if (used > cells) break;
    head += segment;
  }
  return head;
}

/** `text` in at most `cells`; what does not fit is `…` at the end. */
export function cutToCells(text: string, cells: number): string {
  if (cells <= 0) return "";
  return cellWidth(text) <= cells ? text : `${headOf(text, cells - 1)}…`;
}

export function padToCells(text: string, cells: number): string {
  return text + " ".repeat(Math.max(0, cells - cellWidth(text)));
}

/** The end of `text` that takes at most `cells`. */
export function tailOf(text: string, cells: number): string {
  let used = 0;
  let tail = "";
  for (const letter of lettersOf(text).reverse()) {
    used += cellWidth(letter);
    if (used > cells) break;
    tail = letter + tail;
  }
  return tail;
}

/** One line of text as rows of at most `cells`, cut between any two letters. Nothing is left out. */
export function cellRows(text: string, cells: number): string[] {
  if (cellWidth(text) <= cells) return [text];
  const rows: string[] = [];
  let row = "";
  let used = 0;
  for (const { segment: letter } of LETTERS.segment(text)) {
    const next = cellWidth(letter);
    if (row !== "" && used + next > cells) {
      rows.push(row);
      row = "";
      used = 0;
    }
    row += letter;
    used += next;
  }
  return [...rows, row];
}

/** Whether terminals may disagree about the width of `text`. */
export function widthMayVary(text: string): boolean {
  return MAY_VARY.test(text);
}
