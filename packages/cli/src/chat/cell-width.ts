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

/** Signs that some terminals draw in two cells and others in one ("ambiguous" in Unicode): `●`, `…`, `→`, `─`, `“`, `я`. */
export interface WideSigns {
  readonly isWide: (sign: string) => boolean;
  /** Whether the terminal itself has said so. */
  readonly isTold: boolean;
}

/** Where a sign can be such a one: the letters of China, Japan and Korea are always wide. */
const MAY_BE_WIDE = /[\u00a1-\u2e7f\u3248-\u324f\ue000-\uf8ff\ufffd]/gu;
/**
 * `string-width` and the packages built on it count such a sign as one cell. In a text for them the wide ones are therefore
 * replaced by the sign so far behind it: nobody uses those, and they count as two.
 */
const STAND_IN = 0x3_0000;
const STAND_INS = /[\u{30000}-\u{3ffff}]/gu;

let wideSigns: WideSigns | undefined;
const wideOnes = new Map<string, boolean>();
const followers = new Set<(signs: WideSigns | undefined) => void>();
let version = 0;
/** Another number whenever the signs are counted in another way: what was laid out before has to be laid out again. */
export const widthVersion = (): number => version;

function isWideSign(sign: string): boolean {
  let isWide = wideOnes.get(sign);
  if (isWide === undefined) {
    // The marks of the chat are narrow by Unicode; a terminal that says otherwise is believed.
    const canBe =
      stringWidth(sign, { ambiguousIsNarrow: false }) === 2 ||
      (wideSigns?.isTold === true && /[\u203a\u2700-\u27bf]/u.test(sign));
    isWide = stringWidth(sign) === 1 && canBe && wideSigns?.isWide(sign) === true;
    wideOnes.set(sign, isWide);
  }
  return isWide;
}

/** From now on the signs are counted so; `undefined`: one cell for each, as nearly every terminal draws them. */
export function countWideSigns(signs: WideSigns | undefined): void {
  if (wideSigns === undefined && signs === undefined) return;
  wideSigns = signs;
  version += 1;
  wideOnes.clear();
  known.clear();
  for (const follow of followers) follow(signs);
}

/** Calls `follow` with how the signs are counted, now and after each change. Returns the way to stop. */
export function followWideSigns(follow: (signs: WideSigns | undefined) => void): () => void {
  followers.add(follow);
  if (wideSigns !== undefined) follow(wideSigns);
  return () => void followers.delete(follow);
}

/** `text` for `string-width`, `wrap-ansi` and the like, which then count its wide signs as two cells. */
export function asCounted(text: string): string {
  if (wideSigns === undefined || PLAIN.test(text) || text.search(STAND_INS) >= 0) return text;
  return text.replace(MAY_BE_WIDE, (sign) =>
    isWideSign(sign) ? String.fromCodePoint(STAND_IN + sign.codePointAt(0)!) : sign,
  );
}

/** A text of {@link asCounted} with its own signs again. */
export function asWritten(text: string): string {
  return text.replace(STAND_INS, (sign) => String.fromCodePoint(sign.codePointAt(0)! - STAND_IN));
}

/** `text` laid out by `work`, which goes by `string-width`: with the cells its signs take in this terminal. */
export function laidOut(text: string, work: (text: string) => string): string {
  const counted = asCounted(text);
  return counted === text ? work(text) : asWritten(work(counted));
}

/** A line across `cells`. A terminal that may draw `─` in two cells and has not said so gets one of `-`. */
export function lineAcross(cells: number): string {
  if (!isWideSign("─")) return "─".repeat(cells);
  return wideSigns?.isTold === true ? "─".repeat(Math.floor(cells / 2)) : "-".repeat(cells);
}

const NEXT_BEST: Readonly<Record<string, string>> = { "─": "-", "━": "-", "│": "|" };

/** Signs of a table or a frame, which has one cell for each: those that the terminal draws in two become `-`, `|` and `+`. */
export function frameSigns(signs: string): string {
  return wideSigns === undefined
    ? signs
    : signs.replace(/[\u2500-\u257f]/gu, (sign) => (isWideSign(sign) ? (NEXT_BEST[sign] ?? "+") : sign));
}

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
  return PLAIN.test(text)
    ? text.length
    : remembered(text, (written) => measureText(asCounted(written)));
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
  if (cellWidth(text) <= cells) return text;
  const left = cells - cellWidth("…");
  return left < 0 ? ".".repeat(cells) : `${headOf(text, left)}…`;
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
