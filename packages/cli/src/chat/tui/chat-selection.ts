/**
 * Marking with the mouse in the full-screen chat. The program asks the terminal for the mouse (the wheel has to scroll
 * the chat), so the terminal's own marking is off, and the chat does it: drag, two clicks for a word, three for a line,
 * further than the window with the chat scrolling along. Letting go copies.
 *
 * A mark holds on to messages, not to rows of the window, so it stays on its words whatever arrives.
 */
import { TWO_ROWS_FROM } from "./bottom-rows.js";
import type { MouseButtonEvent } from "./mouse.js";
import {
  lineAt,
  markCells,
  textBetween,
  withWord,
  wordAt,
  type DrawnRows,
  type TextPoint,
} from "./drawn-text.js";

/** Two clicks at one place within this time belong together. */
const CLICKS_TOGETHER_MS = 400;
/** One step of the chat while the pointer is held beyond the window. */
const EDGE_STEP_MS = 40;
/** How long the word about a copy stands there. */
const COPIED_MS = 2_000;

/** What the marks need to know about the scrolling chat. Rows of the window count from 0. */
export interface MarkedChat {
  /** The message that is drawn in this row of the window, and its own row there. */
  readonly pointAt: (row: number) => { readonly id: string; readonly row: number } | undefined;
  /** The terminal row (from 0) of the window's first row, and its height. */
  readonly window: () => { readonly top: number; readonly rows: number };
  /** The messages that are drawn now, in order, with their text. */
  readonly drawn: () => readonly string[];
  readonly textOf: (id: string) => DrawnRows | undefined;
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
  /** The width of the window, for the word about a copy. */
  readonly columns: () => number;
}

interface Range {
  readonly from: TextPoint;
  readonly to: TextPoint;
}

export class ChatSelection {
  private marked: Range | undefined;
  /** The words that were found (chat-find.ts): shown as a mark is, but no key takes it away, and Ctrl+C does not copy it. */
  private found: Range | undefined;
  private press:
    | {
        readonly at: number;
        readonly col: number;
        readonly row: number;
        readonly clicks: number;
        readonly start: Range;
      }
    | undefined;
  private pointer: { readonly col: number; readonly row: number } | undefined;
  private lastClick:
    | { readonly at: number; readonly col: number; readonly row: number; readonly clicks: number }
    | undefined;
  private edge: ReturnType<typeof setInterval> | undefined;
  private words: readonly string[] | undefined;
  private wordTimer: ReturnType<typeof setTimeout> | undefined;
  /** The text of marked messages, kept while they were drawn: the end of a long mark has left the screen. */
  private readonly texts = new Map<string, DrawnRows>();

  constructor(
    private readonly chat: MarkedChat,
    private readonly now: () => number = Date.now,
  ) {}

  get isMarked(): boolean {
    return this.marked !== undefined;
  }

  /** A button of the mouse. Returns "click" for a plain click that marked nothing. */
  mouse(event: MouseButtonEvent): "click" | "marking" | "beside" {
    const { top, rows } = this.chat.window();
    const col = event.col - 1;
    const row = event.row - 1 - top;
    if (event.kind === "press") {
      this.clear(); // the button before may never have come up here
      if (event.button !== "left" || row < 0 || row >= rows) return "beside";
      return this.pressed(col, row);
    }
    if (this.press === undefined) return "beside";
    if (event.kind === "drag") {
      if (col !== this.press.col || row !== this.press.row || this.marked !== undefined) {
        this.pointer = { col, row };
        this.follow();
        this.scrollAtEdge();
      }
      return "marking";
    }
    return this.released();
  }

  private pressed(col: number, row: number): "marking" | "beside" {
    const place = this.chat.pointAt(row);
    if (place === undefined) return "beside";
    const at = this.now();
    const last = this.lastClick;
    const again =
      last !== undefined &&
      at - last.at < CLICKS_TOGETHER_MS &&
      last.row === row &&
      Math.abs(last.col - col) <= 1;
    const clicks = again ? (last.clicks % 3) + 1 : 1;
    const start = this.unitAt({ ...place, col }, clicks);
    this.lastClick = { at, col, row, clicks };
    this.press = { at, col, row, clicks, start };
    this.chat.hold(true);
    if (clicks > 1) this.mark(start);
    return "marking";
  }

  private released(): "click" | "marking" {
    this.letGo();
    if (this.marked === undefined) return "click";
    this.copy();
    return "marking";
  }

  /**
   * The button is up, or nobody will say so any more: the mouse was switched off, the pointer was in another pane when it
   * came up, a key was pressed. Without this the chat would stay where it is held, or run on at the edge.
   */
  letGo(): void {
    clearInterval(this.edge);
    this.edge = undefined;
    if (this.press === undefined) return;
    this.press = undefined;
    this.pointer = undefined;
    this.chat.hold(false);
  }

  /** The wheel while a button is held marks further; while the chat runs at the edge, it ends that. */
  wheel(): void {
    if (this.edge !== undefined) this.letGo();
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
    const { rows } = this.chat.window();
    const place = this.chat.pointAt(Math.min(Math.max(0, this.pointer.row), rows - 1));
    if (place === undefined) return;
    const { start, clicks } = this.press;
    const col =
      this.pointer.row < 0
        ? 0
        : this.pointer.row >= rows
          ? Number.MAX_SAFE_INTEGER
          : Math.max(0, this.pointer.col);
    const end = this.unitAt({ ...place, col }, clicks);
    this.mark({
      from: this.isBefore(end.from, start.from) ? end.from : start.from,
      to: this.isBefore(start.to, end.to) ? end.to : start.to,
    });
  }

  private mark(range: Range): void {
    this.marked = range;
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
      const row = this.pointer?.row ?? 0;
      // No pointer gets above the first row of the terminal: there the first row is the edge.
      if (row === 0 && top === 0 && (this.press?.row ?? 0) > 0) return 1;
      return row < 0 ? -row : row >= rows ? rows - 1 - row : 0;
    };
    if (beyond() === 0) {
      clearInterval(this.edge);
      this.edge = undefined;
      return;
    }
    this.edge ??= setInterval(() => {
      const rows = beyond();
      if (rows !== 0 && this.chat.scrollBy(Math.sign(rows) * Math.min(4, Math.abs(rows)))) return;
      clearInterval(this.edge);
      this.edge = undefined;
    }, EDGE_STEP_MS);
  }

  /** Every new layout: the chat may have moved under the pointer. */
  placed(): void {
    if (this.marked !== undefined && this.press !== undefined) this.follow();
  }

  /** The running answer became this message. */
  renamed(before: string, after: string): void {
    const point = (one: TextPoint): TextPoint => (one.id === before ? { ...one, id: after } : one);
    const range = (one: Range): Range => ({ from: point(one.from), to: point(one.to) });
    if (this.marked !== undefined) this.marked = range(this.marked);
    if (this.press !== undefined) this.press = { ...this.press, start: range(this.press.start) };
    const text = this.texts.get(before);
    if (text !== undefined) {
      this.texts.delete(before);
      this.texts.set(after, text);
    }
  }

  /** For Ctrl+C: copies what is marked where it can be seen, and nothing that was marked long ago. */
  copySeen(): boolean {
    const { rows } = this.chat.window();
    return (
      Array.from({ length: rows }, (_, row) => this.marksIn(row)).some(
        (part) => part !== undefined,
      ) && this.copy()
    );
  }

  /** Copies what is marked. False when there was nothing to copy. */
  private copy(): boolean {
    if (this.marked === undefined) return false;
    const { from, to } = this.marked;
    const text = this.chat
      .between(from.id, to.id)
      .map((id) => {
        const rows = this.texts.get(id) ?? this.chat.textOf(id) ?? [];
        return textBetween(
          rows,
          id === from.id ? from : { row: 0, col: 0 },
          id === to.id ? to : undefined,
        );
      })
      .join("\n")
      .replace(/^\n+|\n+$/gu, "");
    if (text.length === 0) return false;
    this.say(this.chat.copy(text));
    return true;
  }

  showFound(from: TextPoint | undefined, to: TextPoint | undefined): void {
    if (from === undefined && this.found === undefined) return;
    this.found = from === undefined || to === undefined ? undefined : { from, to };
    this.chat.repaint();
  }

  /** The marked cells in a row of the window. */
  private marksIn(
    row: number,
    marked = this.marked,
  ): { readonly from: number; readonly to: number } | undefined {
    const place = this.chat.pointAt(row);
    if (marked === undefined || place === undefined) return undefined;
    const { from, to } = marked;
    const begin = { ...place, col: 0 };
    const end = { ...place, col: Number.MAX_SAFE_INTEGER };
    if (this.isBefore(to, begin) || this.isBefore(end, from)) return undefined;
    return {
      from: this.isBefore(begin, from) ? from.col : 0,
      to: this.isBefore(to, end) ? to.col : Infinity,
    };
  }

  private say(words: readonly string[]): void {
    this.words = words;
    clearTimeout(this.wordTimer);
    this.wordTimer = setTimeout(() => {
      this.words = undefined;
      this.chat.repaint();
    }, COPIED_MS);
    this.chat.repaint();
  }

  clear(): void {
    this.letGo();
    if (this.marked === undefined) return;
    this.marked = undefined;
    this.texts.clear();
    this.chat.repaint();
  }

  end(): void {
    clearInterval(this.edge);
    clearTimeout(this.wordTimer);
  }

  /** The painted screen with what is marked in it. */
  paint(output: string): string {
    const shown = this.marked ?? this.found;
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
    if (this.words !== undefined)
      lines[lines.length - 1] = withWord(lines.at(-1)!, this.words, this.chat.columns(), lines.length < TWO_ROWS_FROM);
    return lines.join("\n");
  }
}
