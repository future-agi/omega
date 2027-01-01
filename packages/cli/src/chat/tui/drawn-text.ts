/**
 * The text of a drawn message, row by row, for marking and copying with the mouse. It is read from the layout, not
 * from the painted rows: frames are no text and never come along, and a line that only the window has broken is known
 * as one line.
 */
import { stripVTControlCharacters } from "node:util";
import { styledCharsFromTokens, styledCharsToString, tokenize } from "@alcalzone/ansi-tokenize";
import type { DOMElement } from "ink";
import { cellWidth, laidOut } from "../cell-width.js";
import { keptRows } from "./kept-rows.js";
import { wrapLine } from "./wrap-by-signs.js";

/** One piece of text in a row. `goesOn`: the window broke the line here, and the next row holds the rest. */
export interface DrawnText {
  readonly x: number;
  readonly text: string;
  readonly goesOn: boolean;
  /** So far is the rest of a line set in: the blanks before it are no text. */
  readonly setIn?: number;
}

/** What the layout says about one row of a line that Omega itself has broken (components/surface/AnswerParts.tsx). */
export interface LineRow {
  readonly setIn?: number;
  /** The line goes on in the next row; these blanks stood between the two. */
  readonly goesOnWith?: string;
  /** Chrome row (such as a code-fence language label) skipped during mouse drag-selection copy. */
  readonly notCopied?: true;
  /** A click on this part of the layout opens this address (`[Copy]` over code, a row of the work). It stays inside the chat. */
  readonly opens?: string;
}

/** An address in one row of a message, with the first and the last cell of the words that open it. */
export interface DrawnLink {
  readonly address: string;
  readonly from: number;
  readonly to: number;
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
export function cellsOf(text: string): readonly Cell[] {
  let at = 0;
  return Array.from(graphemes.segment(text), ({ segment }) => {
    const cell = { value: segment, at, width: Math.max(1, cellWidth(segment)) };
    at += cell.width;
    return cell;
  });
}

const PLAIN = /^[ -~]*$/u;

/** The same rows for a line of plain letters, each of them one cell wide: to measure thousands of pasted lines takes seconds. */
export function rowsOfPlainLine(line: string, width: number): readonly string[] {
  if (line.length <= width) return [line];
  const rows = [""];
  const add = (text: string): void => void (rows[rows.length - 1] += text);
  const room = (): number => width - rows.at(-1)!.length;
  for (const [index, word] of line.split(" ").entries()) {
    if (index > 0) {
      if (room() <= 0) rows.push("");
      add(" ");
    }
    if (word.length <= width) {
      if (word.length > room() && room() < width) rows.push("");
      add(word);
      continue;
    }
    // A word that is longer than a row begins in this one, unless it then needs a row more.
    if (Math.floor((word.length - 1) / width) < 1 + Math.floor((word.length - room() - 1) / width)) rows.push("");
    for (let rest = word; rest !== ""; ) {
      if (room() === 0) rows.push("");
      const here = room();
      add(rest.slice(0, here));
      rest = rest.slice(here);
    }
  }
  return rows;
}

/** The rows Ink makes of one line (its wrap-text.js): in fewer cells when a terminal may draw it wider. */
function rowsOfLine(line: string, width: number, cells = width): readonly string[] {
  if (cells === width && PLAIN.test(line)) return rowsOfPlainLine(line, width);
  if (cellWidth(line) <= width) return [line];
  const wrapped = laidOut(line, (text) => wrapLine(text, cells).join("\n"));
  const rows = wrapped.split("\n");
  const most = Math.max(...rows.map((row) => cellWidth(row)));
  if (most <= width || cells <= 1) return rows;
  const fewer = Math.max(1, Math.min(cells - 1, Math.floor((cells * width) / most)));
  return rows.flatMap((row) => (cellWidth(row) > width ? rowsOfLine(row, width, fewer) : [row]));
}

type InkNode = DOMElement["childNodes"][number];

function textOf(node: InkNode): string {
  return node.nodeName === "#text" ? node.nodeValue : node.childNodes.map(textOf).join("");
}

/**
 * The edges of a surface or a frame round the words (components/surface): the chat's own, no text of anybody. Such a row is never broken by the
 * window, and the words of a message always may be. The signs of who speaks say themselves that they are not copied (marks.ts).
 */
const EDGES = /^\s*(?:[▄▀]+|[┌└+][─-].*)$/u;

/** Painted rows for the shell: without the margin of the page and the name that hangs in it. `cells`: before the words. */
export function withoutMargin(painted: string, cells: number): string {
  if (cells <= 0) return painted;
  return painted
    .split("\n")
    .map((row) => styledCharsToString(styledCharsFromTokens(tokenize(row)).slice(cells)))
    .join("\n");
}

/** The text of `box` and everything in it, or of what stands `within` these rows. Rows and columns count from the box's own corner. */
export function drawnRows(
  box: DOMElement,
  within?: { readonly from: number; readonly to: number },
): DrawnRows {
  const height = box.yogaNode?.getComputedHeight() ?? 0;
  const rows: DrawnText[][] = Array.from({ length: height }, () => []);
  const read = (node: InkNode, x: number, y: number): void => {
    const layout = node.yogaNode;
    if (node.nodeName === "#text" || layout === undefined || node.style.display === "none") return;
    if (node.nodeName !== "ink-text") {
      if ((node.style as LineRow).notCopied === true) return;
      for (const child of node.childNodes) {
        const top = y + (child.yogaNode?.getComputedTop() ?? 0);
        const height = child.yogaNode?.getComputedHeight() ?? 0;
        if (within !== undefined && (top > within.to || top + height <= within.from)) continue;
        read(child, x + (child.yogaNode?.getComputedLeft() ?? 0), top);
      }
      const { setIn, goesOnWith } = node.style as LineRow;
      const last = rows[y]?.at(-1);
      if (setIn !== undefined && last !== undefined)
        rows[y]![rows[y]!.length - 1] = { ...last, setIn, ...(goesOnWith === undefined ? {} : { text: last.text + goesOnWith, goesOn: true }) };
      return;
    }
    const width = Math.max(1, layout.getComputedWidth());
    const wraps = (node.style.textWrap ?? "wrap") === "wrap";
    let row = y;
    if (!wraps && EDGES.test(stripVTControlCharacters(textOf(node)).trimEnd())) return;
    const text = textOf(node);
    const lines = wraps ? keptRows(node, text, width, rowsOfLine) : text.split("\n").map((line) => [line]);
    for (const parts of lines) {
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

/** How a link begins and ends in a text, and the signs for colours between. */
const LINK_OR_SIGN = /\u001B\]8;;([^\u0007\u001B]*)\u0007|\u001B\[[0-9;:]*[A-Za-z]/gu;

/** The links of one drawn row, in cells. */
export function linksIn(row: string): readonly DrawnLink[] {
  const links: { address: string; from: number; to: number }[] = [];
  let address = "";
  let at = 0;
  let read = 0;
  const words = (text: string): void => {
    const cells = cellsOf(stripVTControlCharacters(text)).reduce((sum, { width }) => sum + width, 0);
    const last = links.at(-1);
    if (address !== "" && cells > 0) {
      if (last?.address === address && last.to === at - 1) last.to += cells;
      else links.push({ address, from: at, to: at + cells - 1 });
    }
    at += cells;
  };
  for (const sign of row.matchAll(LINK_OR_SIGN)) {
    words(row.slice(read, sign.index));
    read = sign.index + sign[0].length;
    if (sign[1] !== undefined) address = sign[1];
  }
  words(row.slice(read));
  return links;
}

/** Every text in `box` that stands in row `row`, with its place, counted from the box's own corner. */
function eachTextIn(
  box: DOMElement,
  row: number,
  visit: (node: DOMElement, x: number, y: number, width: number) => void,
): void {
  const read = (node: InkNode, x: number, y: number): void => {
    const layout = node.yogaNode;
    if (node.nodeName === "#text" || layout === undefined || node.style.display === "none") return;
    if (node.nodeName === "ink-text") {
      if (row >= y && row < y + layout.getComputedHeight())
        visit(node, x, y, Math.max(1, layout.getComputedWidth()));
      return;
    }
    for (const child of node.childNodes) {
      const { yogaNode } = child;
      read(child, x + (yogaNode?.getComputedLeft() ?? 0), y + (yogaNode?.getComputedTop() ?? 0));
    }
  };
  read(box, 0, 0);
}

/** The part of the layout itself in one cell that a click opens, and what: `[Copy]` over code. No word of it is a link. */
export function partAt(box: DOMElement, row: number, col: number): DrawnLink | undefined {
  const read = (node: InkNode, x: number, y: number): DrawnLink | undefined => {
    const layout = node.yogaNode;
    if (node.nodeName === "#text" || layout === undefined || node.style.display === "none") return undefined;
    if (row < y || row >= y + layout.getComputedHeight()) return undefined;
    const { opens } = node.style as LineRow;
    const width = layout.getComputedWidth();
    if (opens !== undefined && col >= x && col < x + width) return { address: opens, from: x, to: x + width - 1 };
    if (node.nodeName === "ink-text") return undefined;
    for (const child of node.childNodes) {
      const { yogaNode } = child;
      const found = read(child, x + (yogaNode?.getComputedLeft() ?? 0), y + (yogaNode?.getComputedTop() ?? 0));
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return read(box, 0, 0);
}

/**
 * The link in one cell of a message, as it is drawn there now: its address and the cells of it in that row. Only the text that stands in this
 * row is laid out, and only when it holds a link at all: a click into a long pasted text costs nothing.
 */
export function linkAt(box: DOMElement, row: number, col: number): DrawnLink | undefined {
  let found: DrawnLink | undefined;
  eachTextIn(box, row, (node, x, y, width) => {
    if (col < x || col >= x + width) return;
    const text = textOf(node);
    if (!text.includes("\u001B]8;;")) return;
    const wraps = (node.style.textWrap ?? "wrap") === "wrap";
    let at = y;
    for (const line of text.split("\n")) {
      const parts = wraps ? rowsOfLine(line, width) : [line];
      if (row < at + parts.length) {
        const part = parts[row - at]!;
        const links = linksIn(node.internal_transform?.(part, row - y) ?? part);
        const link = links.find(({ from, to }) => col >= x + from && col <= x + to);
        // What is cut off at the edge of the window is not there.
        if (link !== undefined)
          found = { ...link, from: x + link.from, to: x + Math.min(link.to, width - 1) };
        return;
      }
      at += parts.length;
    }
  });
  // The name of a file in a row that opens is a link of its own.
  return found ?? partAt(box, row, col);
}

/** Every part of the layout in `box` that a click opens, from the top, for the keys: its address, and the row in which it begins. */
export function partsIn(box: DOMElement): readonly { readonly address: string; readonly row: number }[] {
  const found: { address: string; row: number }[] = [];
  const read = (node: InkNode, y: number): void => {
    if (node.nodeName === "#text" || node.nodeName === "ink-text" || node.yogaNode === undefined || node.style.display === "none") return;
    const { opens } = node.style as LineRow;
    if (opens !== undefined) found.push({ address: opens, row: y });
    for (const child of node.childNodes) read(child, y + (child.yogaNode?.getComputedTop() ?? 0));
  };
  read(box, 0);
  return found;
}

/** Who speaks, and the mark of the person's words: signs of the chat, no text of anybody. */
const SIGN = /^(?:\u258C .*|\u276F\s*)$/u;

/** A row without the chat's own signs. */
export const wordsIn = (row: readonly DrawnText[] | undefined): readonly DrawnText[] =>
  (row ?? []).filter((piece) => piece.x > 0 || !SIGN.test(piece.text));

/**
 * Where the block around a row begins, a paragraph, a list or a piece of code: its indent is the layout's. A row that begins with blanks says
 * it only where all of them do: the name of the language at the right end of a code's first row is one text with the blanks before it.
 */
function marginOf(rows: DrawnRows, row: number): number {
  let margin = Infinity;
  let blank = Infinity;
  const look = (at: number): boolean => {
    const first = wordsIn(rows[at]).find((piece) => piece.text.trim().length > 0);
    if (first?.text.startsWith(" ") === true) blank = Math.min(blank, first.x);
    else if (first !== undefined) margin = Math.min(margin, first.x);
    return first !== undefined;
  };
  for (let at = row; look(at); at -= 1);
  for (let at = row + 1; look(at); at += 1);
  const from = margin === Infinity ? blank : margin;
  return from === Infinity ? 0 : from;
}

/** The line that goes on from `row` to the next one, or undefined where a line really ends. */
function goesOnAt(rows: DrawnRows, row: number): boolean {
  const last = rows[row]?.at(-1);
  const next = rows[row + 1];
  const edge = (piece: DrawnText): number => piece.x - (piece.setIn ?? 0);
  return last?.goesOn === true && next?.length === 1 && edge(next[0]!) === edge(last);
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
  // The empty row that ends the person's block is no part of what they said.
  return to === undefined ? text.replace(/\n+$/u, "") : text.endsWith("\n") ? text.slice(0, -1) : text;
}

const WORD = /[\p{L}\p{N}\p{M}_\-./\\~+@]/u;
const ADDRESS = /\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]]/gu;

/** The word, the path or the web address at a cell. */
export function wordAt(
  rows: DrawnRows,
  row: number,
  col: number,
): { readonly from: number; readonly to: number } {
  const piece = rows[row]?.find((one) => col >= one.x && col < one.x + cellWidth(one.text));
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

/** The letters of a line alone. The last sigma of a word looks different in small letters, and only in a whole word. */
const lettersIn = (text: string): string =>
  asSaid(text).replace(/\s+/gu, "").replaceAll("\u03C2", "\u03C3");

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
  const letters = lettersIn(words);
  const places = [];
  for (let row = 0; row < rows.length; row += 1) {
    // To count the cells of every letter takes long, and a pasted text has thousands of lines: only where the words can stand.
    const first = row;
    while (goesOnAt(rows, row)) row += 1;
    const texts = rows.slice(first, row + 1).flatMap(wordsIn);
    if (!texts.map(({ text }) => lettersIn(text)).join("").includes(letters)) continue;
    row = first;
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
      at += Math.max(1, cellWidth(char.value));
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
 * then whole parts of the row give way from its end, but never the first. Where the chat has one row there (`isOnlyRow`), what
 * Omega may do, what runs and how much context is left stay: the folder, the model and the money before the context give way,
 * in this order, and there is no word where that leaves no room for one.
 */
export function withWord(painted: string, words: readonly string[], columns: number, isOnlyRow = false): string {
  const plain = stripVTControlCharacters(painted).trimEnd();
  if (plain === "") return `  ${words.find((word) => cellWidth(word) + 2 <= columns) ?? ""}`;
  // The free room between the two ends of the row holds the word, and nothing gives way.
  const free = / {4,}(?=\S)/u.exec(plain.replace(/^ +/u, (indent) => "\u00A0".repeat(indent.length)));
  if (free !== null) {
    const start = cellWidth(plain.slice(0, free.index)), room = free[0].length - 3;
    const word = words.find((one) => cellWidth(` \u00B7 ${one}`) <= room);
    if (word !== undefined) return `${painted}\u001B[${start + 1}G\u001B[0m \u00B7 ${word}`;
  }
  const between = isOnlyRow ? / {2,}(?=\S)/u.exec(plain.replace(/^ +/u, (indent) => "\u00A0".repeat(indent.length))) : null;
  if (between !== null) {
    const start = cellWidth(plain.slice(0, between.index)), right = between.index + between[0].length;
    for (const { index } of plain.slice(right).matchAll(/ \u00B7 /gu)) {
      const from = cellWidth(plain.slice(0, right + index + 3));
      const after = words.map((word) => ` \u00B7 ${word}`).find((one) => start + cellWidth(one) + 3 <= from);
      if (after !== undefined) return `${painted}\u001B[${start + 1}G\u001B[0m${after}${" ".repeat(from - start - cellWidth(after))}`;
    }
  }
  const ends = [...plain.matchAll(/ \u00B7 |(?<=\S) {4,}/gu)].map(({ index }) => index).concat(plain.length);
  // The words of the context are always the same ones (bottom-rows.ts).
  const stay = isOnlyRow ? ends.findIndex((end) => plain.slice(0, end).includes("context")) + 1 || ends.length : 1;
  for (let kept = ends.length; kept >= stay; kept -= 1) {
    const start = cellWidth(plain.slice(0, ends[kept - 1]));
    for (const word of words) {
      const after = ` \u00B7 ${word}`;
      if (start + cellWidth(after) <= columns) return `${painted}\u001B[${start + 1}G\u001B[0m\u001B[K${after}`;
    }
  }
  return painted;
}
