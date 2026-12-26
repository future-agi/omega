/**
 * The text of a drawn message, row by row, for marking and copying with the mouse. It is read from the layout, not
 * from the painted rows: frames are no text and never come along, and a line that only the window has broken is known
 * as one line.
 */
import { stripVTControlCharacters } from "node:util";
import { styledCharsFromTokens, styledCharsToString, tokenize } from "@alcalzone/ansi-tokenize";
import { cellsAtMost, type DOMElement } from "ink";
import wrapAnsi from "wrap-ansi";
import { laidOut } from "../cell-width.js";

/** One piece of text in a row. `goesOn`: the window broke the line here, and the next row holds the rest. */
export interface DrawnText {
  readonly x: number;
  readonly text: string;
  readonly goesOn: boolean;
}

/** The pieces of every row, from left to right. */
export type DrawnRows = readonly (readonly DrawnText[])[];

/** A cell of the chat, by message. */
export interface TextPoint {
  readonly id: string;
  readonly row: number;
  readonly col: number;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface Cell {
  readonly value: string;
  readonly at: number;
  readonly width: number;
}

/** The characters of a text with the cell each one begins at, as Ink places them. */
function cellsOf(text: string): readonly Cell[] {
  let at = 0;
  return Array.from(graphemes.segment(text), ({ segment }) => {
    const cell = { value: segment, at, width: Math.max(1, cellsAtMost(segment)) };
    at += cell.width;
    return cell;
  });
}

/** The rows Ink makes of one line (its wrap-text.js): in fewer cells when a terminal may draw it wider. */
function rowsOfLine(line: string, width: number, cells = width): readonly string[] {
  if (cellsAtMost(line) <= width) return [line];
  const wrapped = laidOut(line, (text) => wrapAnsi(text, cells, { trim: false, hard: true }));
  const rows = wrapped.split("\n");
  const most = Math.max(...rows.map((row) => cellsAtMost(row)));
  if (most <= width || cells <= 1) return rows;
  const fewer = Math.max(1, Math.min(cells - 1, Math.floor((cells * width) / most)));
  return rows.flatMap((row) => (cellsAtMost(row) > width ? rowsOfLine(row, width, fewer) : [row]));
}

type InkNode = DOMElement["childNodes"][number];

function textOf(node: InkNode): string {
  return node.nodeName === "#text" ? node.nodeValue : node.childNodes.map(textOf).join("");
}

/** The text of `box` and everything in it. Rows and columns count from the box's own corner. */
export function drawnRows(box: DOMElement): DrawnRows {
  const height = box.yogaNode?.getComputedHeight() ?? 0;
  const rows: DrawnText[][] = Array.from({ length: height }, () => []);
  const read = (node: InkNode, x: number, y: number): void => {
    const layout = node.yogaNode;
    if (node.nodeName === "#text" || layout === undefined || node.style.display === "none") return;
    if (node.nodeName !== "ink-text") {
      for (const child of node.childNodes) {
        read(
          child,
          x + (child.yogaNode?.getComputedLeft() ?? 0),
          y + (child.yogaNode?.getComputedTop() ?? 0),
        );
      }
      return;
    }
    const width = Math.max(1, layout.getComputedWidth());
    const wraps = (node.style.textWrap ?? "wrap") === "wrap";
    let row = y;
    for (const line of textOf(node).split("\n")) {
      const parts = wraps ? rowsOfLine(line, width) : [line];
      let before: { text: string } | undefined;
      for (const [part, text] of parts.entries()) {
        const piece = { x, text: stripVTControlCharacters(text), goesOn: part < parts.length - 1 };
        const drawn = stripVTControlCharacters(node.internal_transform?.(text, row - y) ?? text);
        // The space at a break that is left out on the screen (page.ts): it stays between the two words.
        if (before !== undefined && ` ${drawn}` === piece.text) {
          before.text += " ";
          piece.text = drawn;
        }
        rows[row]?.push(piece);
        before = piece;
        row += 1;
      }
    }
  };
  read(box, 0, 0);
  for (const row of rows) row.sort((a, b) => a.x - b.x);
  return rows;
}

/** Who speaks, and the mark of the person's words: signs of the chat, no text of anybody. */
const SIGN = /^(?:\u258C .*|\u276F\s*)$/u;

/** A row without the chat's own signs. */
const wordsIn = (row: readonly DrawnText[] | undefined): readonly DrawnText[] =>
  (row ?? []).filter((piece) => piece.x > 0 || !SIGN.test(piece.text));

/** Where the block around a row begins, a paragraph, a list or a piece of code: its indent is the layout's. */
function marginOf(rows: DrawnRows, row: number): number {
  let margin = Infinity;
  const look = (at: number): boolean => {
    const first = wordsIn(rows[at]).find((piece) => piece.text.trim().length > 0);
    if (first !== undefined) margin = Math.min(margin, first.x);
    return first !== undefined;
  };
  for (let at = row; look(at); at -= 1);
  for (let at = row + 1; look(at); at += 1);
  return margin === Infinity ? 0 : margin;
}

/** The line that goes on from `row` to the next one, or undefined where a line really ends. */
function goesOnAt(rows: DrawnRows, row: number): boolean {
  const last = rows[row]?.at(-1);
  const next = rows[row + 1];
  return last?.goesOn === true && next?.length === 1 && next[0]!.x === last.x;
}

/** The text between two cells of one message, both included. Without an end: to the end of the message. */
export function textBetween(
  rows: DrawnRows,
  from: { readonly row: number; readonly col: number },
  to?: { readonly row: number; readonly col: number },
): string {
  let text = "";
  let isBlank = true;
  for (
    let row = Math.max(0, from.row);
    row < rows.length && (to === undefined || row <= to.row);
    row += 1
  ) {
    const first = row === from.row ? from.col : 0;
    const last = to !== undefined && row === to.row ? to.col : Infinity;
    const isRest = row > from.row && goesOnAt(rows, row - 1);
    const words = wordsIn(rows[row]);
    if (words.length === 0 && isBlank) continue; // the room above the first words, and who speaks
    isBlank = false;
    let at = isRest ? words[0]!.x : marginOf(rows, row);
    let line = "";
    for (const piece of words) {
      const kept = cellsOf(piece.text).filter(
        (cell) => piece.x + cell.at + cell.width > first && piece.x + cell.at <= last,
      );
      if (kept.length === 0) continue;
      const begins = piece.x + kept[0]!.at;
      // Blanks between two pieces, and in front of the first one, but none in front of where the marking began.
      if (line.length > 0 || begins > first)
        line += " ".repeat(Math.max(0, begins - Math.max(at, line.length > 0 ? 0 : first)));
      line += kept.map((cell) => cell.value).join("");
      at = begins + kept.reduce((sum, cell) => sum + cell.width, 0);
    }
    const goesOn = goesOnAt(rows, row) && (to === undefined || row < to.row);
    text += goesOn ? line : `${line.trimEnd()}\n`;
  }
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

const WORD = /[\p{L}\p{N}\p{M}_\-./\\~+@]/u;
const ADDRESS = /\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]]/gu;

/** The word, the path or the web address at a cell. */
export function wordAt(
  rows: DrawnRows,
  row: number,
  col: number,
): { readonly from: number; readonly to: number } {
  const piece = rows[row]?.find((one) => col >= one.x && col < one.x + cellsAtMost(one.text));
  if (piece === undefined) return { from: col, to: col };
  const cells = cellsOf(piece.text);
  const at = cells.findIndex((cell) => piece.x + cell.at + cell.width > col);
  let from = at;
  let to = at;
  if (WORD.test(cells[at]!.value)) {
    while (from > 0 && WORD.test(cells[from - 1]!.value)) from -= 1;
    while (to + 1 < cells.length && WORD.test(cells[to + 1]!.value)) to += 1;
    while (to > at && cells[to]!.value === ".") to -= 1; // the end of a sentence
  }
  const offsets = cells.map(() => 0);
  let length = 0;
  for (const [index, cell] of cells.entries()) {
    offsets[index] = length;
    length += cell.value.length;
  }
  for (const match of piece.text.matchAll(ADDRESS)) {
    if (offsets[at]! < match.index || offsets[at]! >= match.index + match[0].length) continue;
    from = offsets.findIndex((offset) => offset >= match.index);
    to = offsets.filter((offset) => offset < match.index + match[0].length).length - 1;
  }
  return { from: piece.x + cells[from]!.at, to: piece.x + cells[to]!.at + cells[to]!.width - 1 };
}

/** The rows of the whole line that stands in `row`, also where the window has broken it. */
export function lineAt(
  rows: DrawnRows,
  row: number,
): { readonly from: number; readonly to: number } {
  let from = row;
  let to = row;
  while (from > 0 && goesOnAt(rows, from - 1)) from -= 1;
  while (goesOnAt(rows, to)) to += 1;
  return { from, to };
}

const asSaid = (text: string): string => text.normalize("NFC").toLowerCase();

/**
 * Every place where the words stand, from the first cell to the last one, also across the rows of a line that the window has
 * broken. Capitals and small letters are the same.
 */
export function placesOf(
  rows: DrawnRows,
  words: string,
): readonly {
  readonly from: { readonly row: number; readonly col: number };
  readonly to: { readonly row: number; readonly col: number };
}[] {
  const wanted = asSaid(words);
  if (wanted === "") return [];
  const places = [];
  for (let row = 0; row < rows.length; row += 1) {
    /** The line with, for each of its letters, the cell that it stands in. */
    let line = "";
    const cells: { readonly row: number; readonly from: number; readonly to: number }[] = [];
    const add = (text: string, at: number, from: number, to: number): void => {
      const said = asSaid(text);
      line += said;
      for (let i = 0; i < said.length; i += 1) cells.push({ row: at, from, to });
    };
    for (let last = false; !last; ) {
      let end: number | undefined;
      for (const piece of wordsIn(rows[row])) {
        if (end !== undefined && piece.x > end) add(" ", row, end, piece.x - 1);
        for (const cell of cellsOf(piece.text)) {
          const from = piece.x + cell.at;
          add(cell.value, row, from, from + cell.width - 1);
          end = from + cell.width;
        }
      }
      last = !goesOnAt(rows, row);
      if (!last) row += 1;
    }
    for (let at = line.indexOf(wanted); at >= 0; at = line.indexOf(wanted, at + wanted.length)) {
      const [first, end] = [cells[at]!, cells[at + wanted.length - 1]!];
      places.push({ from: { row: first.row, col: first.from }, to: { row: end.row, col: end.to } });
    }
  }
  return places;
}

/** Ink puts text whose width depends on the terminal to its place with this. */
const TO_COLUMN = /\u001B\[(\d+)G/u;
const REVERSE = { type: "ansi", code: "\u001B[7m", endCode: "\u001B[27m" } as const;

/** A painted row with the cells `from` to `to` in reverse, as far as there is text. */
export function markCells(painted: string, from: number, to: number): string {
  const parts = painted.split(TO_COLUMN); // text, column, text, column, text ...
  const placed = parts.flatMap((part, index) =>
    index % 2 === 0
      ? [
          {
            start: index === 0 ? 0 : Number(parts[index - 1]) - 1,
            chars: styledCharsFromTokens(tokenize(part)),
          },
        ]
      : [],
  );
  let first = Infinity;
  let last = -1;
  const cells = placed.map(({ start, chars }) => {
    let at = start;
    return chars.map((char) => {
      const cell = { char, at };
      at += Math.max(1, cellsAtMost(char.value));
      if (char.value.trim().length > 0) {
        first = Math.min(first, cell.at);
        last = Math.max(last, at - 1);
      }
      return cell;
    });
  });
  return cells
    .map((row, index) => {
      const chars = row.map(({ char, at }) =>
        at >= Math.max(from, first) && at <= Math.min(to, last)
          ? { ...char, styles: [...char.styles, REVERSE] }
          : char,
      );
      return (
        (index === 0 ? "" : `\u001B[${placed[index]!.start + 1}G`) + styledCharsToString(chars)
      );
    })
    .join("");
}

/**
 * The last painted row with a word behind its text. Where there is no room, the next shorter of `words` is taken, and only
 * then whole parts of the row give way from its end, but never the first. The one row of a low window (`isOnlyRow`) says what
 * Omega may do, what runs and how much context is left before the folder and the model: those three stay, and there is no
 * word where they leave no room for one.
 */
export function withWord(painted: string, words: readonly string[], columns: number, isOnlyRow = false): string {
  const plain = stripVTControlCharacters(painted).trimEnd();
  if (plain === "") return `  ${words.find((word) => cellsAtMost(word) + 2 <= columns) ?? ""}`;
  const parts = plain.split(" \u00B7 ");
  // The words of the context are always the same ones (bottom-rows.ts).
  const stay = isOnlyRow ? parts.map((part) => part.includes("context")).lastIndexOf(true) + 1 || parts.length : 1;
  for (let kept = parts.length; kept >= stay; kept -= 1) {
    const start = cellsAtMost(parts.slice(0, kept).join(" \u00B7 "));
    for (const word of words) {
      const after = ` \u00B7 ${word}`;
      if (start + cellsAtMost(after) <= columns) return `${painted}\u001B[${start + 1}G\u001B[0m\u001B[K${after}`;
    }
  }
  return painted;
}
