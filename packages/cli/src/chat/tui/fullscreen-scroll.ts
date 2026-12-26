/**
 * Where a person reads in the full-screen chat. The alternate screen has no scrollback of the terminal, so the chat
 * scrolls itself, a row at a time: an answer taller than the window reads from its first row to its last.
 *
 * The place is "this row of this message", not "so many rows from the end". So nothing that arrives below, and no
 * message that turns out higher than expected, moves what is being read. Without a place the window stands at the end
 * and follows it. The answer that is being written is the last thing in the same column.
 *
 * Only the messages around the window are drawn. Their real heights come back from the layout of every frame, before
 * it is painted (`layout`); a height that is not known yet is estimated, and only decides how many messages are drawn.
 */
import type { TuiMessage } from "./types.js";

function wrappedLineCount(text: string, columns: number): number {
  const contentColumns = Math.max(8, columns - 4);
  return text.split("\n").reduce(
    (total, line) => total + Math.max(1, Math.ceil([...line].length / contentColumns)),
    0,
  );
}

/** A rough height for a message that was not drawn yet at this width. */
export function estimateMessageLines(m: TuiMessage, columns = 80): number {
  if (m.role === "tool") {
    if (m.toolGroup !== undefined && m.toolGroup.length > 0) {
      return Math.min(m.toolGroup.length, 10) + 2; // Explored header + verbose member rows + margin
    }
    const out = m.tool?.output ?? "";
    const bodyLines = out.length > 0 ? Math.min(wrappedLineCount(out, columns), 10) : 0;
    return bodyLines + 5; // card border (2) + header + summary + a margin
  }
  const text = m.text ?? "";
  return wrappedLineCount(text, columns) + 2; // speaker header + wrapped body + top margin
}

/** The answer that is being written, as the last thing in the column. It is always drawn; without text it has no rows. */
export const RUNNING_ANSWER = "running-answer";

/** What one frame drew, oldest first: its place in the column and its height. */
export interface DrawnItem {
  readonly id: string;
  readonly top: number;
  readonly rows: number;
}

/** The messages to draw: `start` to before `end`. With `gap`, rows stand between them and the running answer. */
export interface ChatWindow {
  readonly start: number;
  readonly end: number;
  readonly gap: number;
}

interface ReadingPlace {
  readonly id: string;
  /** Rows of this message above the window. */
  readonly cut: number;
  /** Its height, and the layout it was measured in: in another width the same words stand further up or down. */
  readonly of: number;
  readonly key: string;
}

export class ChatScroll {
  private messages: readonly TuiMessage[] = [];
  private index = new Map<string, number>();
  private readonly heights = new Map<string, { readonly key: string; readonly rows: number; readonly of?: TuiMessage }>();
  private key = "";
  private columns = 80;
  private place: ReadingPlace | undefined;
  /** What was there when the end was left: messages, and rows of the running answer. */
  private left = { messages: 0, running: 0 };
  /** While somebody marks with the mouse nothing moves, also at the end. */
  private held: { readonly fromEnd: boolean } | undefined;
  /** What the last frame drew, and the row its column began at. */
  private shown: { readonly drawn: readonly DrawnItem[]; readonly top: number } = { drawn: [], top: 0 };
  /** The window goes elsewhere with the next frame, so what the last one drew does not say what is seen. */
  private isMoving = false;
  /** Messages at the last frame in which the running answer had rows. */
  private messagesWhileRunning = 0;

  /** `view`: rows of the window, until the first layout says it. */
  constructor(private view: number, private readonly onFinished: (id: string) => void = () => {}) {}

  get atEnd(): boolean {
    return this.place === undefined;
  }

  setMessages(messages: readonly TuiMessage[], columns: number, layoutKey: string): void {
    this.columns = columns;
    this.key = `${columns}:${layoutKey}`;
    if (messages === this.messages) return;
    const before = this.messages;
    this.messages = messages;
    this.index = new Map(messages.map((message, at) => [message.id, at]));
    const { place } = this;
    if (place === undefined || place.id === RUNNING_ANSWER || this.index.has(place.id)) return;
    // The message is gone (/clear, /rewind, another view): the nearest older one that is still there.
    let at = before.findIndex((message) => message.id === place.id);
    while (at >= 0 && !this.index.has(before[at]!.id)) at -= 1;
    this.place = at < 0 ? undefined : { ...place, id: before[at]!.id, cut: 0 };
  }

  private rowsAt(at: number): number {
    const message = this.messages[at];
    const known = this.heights.get(message?.id ?? RUNNING_ANSWER);
    if (known?.key === this.key && (known.of === undefined || known.of === message)) return known.rows;
    if (message === undefined) return 0;
    const rows = estimateMessageLines(message, this.columns);
    this.heights.set(message.id, { key: this.key, rows, of: message });
    return rows;
  }

  private indexOf(id: string): number {
    return this.index.get(id) ?? this.messages.length;
  }

  /** Whether everything from this row on fits into the window: then it is the end. */
  private isEnd(at: number, cut: number): boolean {
    let rows = -cut;
    for (let i = at; i <= this.messages.length; i += 1) {
      rows += this.rowsAt(i);
      if (rows > this.view) return false;
    }
    return true;
  }

  /** Scroll by `rows`, positive toward older messages. False when there was nowhere to go. */
  scrollBy(rows: number): boolean {
    if (this.held !== undefined) this.held = { fromEnd: false };
    const end = this.messages.length;
    let at: number;
    let cut: number;
    if (this.place === undefined) {
      at = end;
      let shown = this.rowsAt(end);
      while (at > 0 && shown < this.view) shown += this.rowsAt((at -= 1));
      cut = shown - this.view;
      if (cut < 0) return false; // the whole chat fits
      this.left = { messages: end, running: this.rowsAt(end) };
    } else {
      at = this.indexOf(this.place.id);
      cut = this.place.cut;
    }
    cut -= rows;
    while (cut < 0 && at > 0) cut += this.rowsAt((at -= 1));
    cut = Math.max(0, cut);
    while (at < end && cut >= this.rowsAt(at)) {
      cut -= this.rowsAt(at);
      at += 1;
    }
    const before = this.place;
    this.place = this.isEnd(at, cut)
      ? undefined
      : { id: this.messages[at]?.id ?? RUNNING_ANSWER, cut, of: this.rowsAt(at), key: this.key };
    return this.place?.id !== before?.id || this.place?.cut !== before?.cut;
  }

  page(direction: "up" | "down", overlap: number): void {
    const rows = Math.max(1, this.view - overlap);
    this.scrollBy(direction === "up" ? rows : -rows);
  }

  /**
   * Puts this row of a message into the window, a third from its top. A row that is seen below the first one stays where it is. Whoever
   * holds the chat holds it at the new place. False when something moved: what stands above may turn out to be of another height than
   * was expected, so whoever asked asks again after the next layout.
   */
  show(id: string, row: number): boolean {
    const seen = this.shown.drawn.find((item) => item.id === id);
    if (!this.isMoving && seen !== undefined && row < seen.rows) {
      const at = this.shown.top + seen.top + row;
      if (at > 0 && at < this.view - 1) return true; // the last row says what is below
    }
    const before = this.place;
    if (this.place === undefined) this.left = { messages: this.messages.length, running: this.rowsAt(this.messages.length) };
    let at = this.indexOf(id);
    let cut = row - Math.floor(this.view / 3);
    while (cut < 0 && at > 0) cut += this.rowsAt((at -= 1));
    cut = Math.max(0, cut);
    this.held = undefined;
    this.place = this.isEnd(at, cut)
      ? undefined
      : { id: this.messages[at]?.id ?? RUNNING_ANSWER, cut, of: this.rowsAt(at), key: this.key };
    const isSame = this.place?.id === before?.id && this.place?.cut === before?.cut;
    this.isMoving ||= !isSame;
    return isSame;
  }

  /** What it returns goes back to where the window stands now. */
  remember(): () => void {
    const { place, left, held } = this;
    return () => {
      const isThere = place === undefined || place.id === RUNNING_ANSWER || this.index.has(place.id);
      this.isMoving = true;
      this.place = isThere ? place : undefined;
      this.left = left;
      this.held = held;
    };
  }

  /** Every message, and the running answer behind them. */
  ids(): readonly string[] {
    return [...this.messages.map((message) => message.id), RUNNING_ANSWER];
  }

  toEnd(): void {
    this.place = undefined;
    if (this.held !== undefined) this.held = { fromEnd: false };
  }

  /** `stays`: whoever lets go reads on where the window stands, also when it was held at the end. */
  hold(held: boolean, stays = false): void {
    if (held === (this.held !== undefined)) return;
    if (!held) {
      if (this.held!.fromEnd && !stays) this.place = undefined;
      this.held = undefined;
      return;
    }
    this.held = { fromEnd: this.place === undefined };
    if (this.place !== undefined) return;
    const { drawn, top } = this.shown;
    const first = drawn.filter((item) => item.top + top <= 0 && item.rows > 0).at(-1) ?? drawn[0];
    if (first === undefined) return;
    this.left = { messages: this.messages.length, running: this.rowsAt(this.messages.length) };
    this.place = { id: first.id, cut: -(first.top + top), of: first.rows, key: this.key };
  }

  /** The message in a row of the window, and its own row there. Beside the messages: the nearest one. */
  pointAt(row: number): { readonly id: string; readonly row: number } | undefined {
    const { drawn, top } = this.shown;
    const items = drawn.filter((item) => item.rows > 0);
    const item = items.filter((one) => one.top + top <= row).at(-1) ?? items[0];
    if (item === undefined) return undefined;
    return { id: item.id, row: Math.min(Math.max(0, row - top - item.top), item.rows - 1) };
  }

  order(id: string): number {
    return this.indexOf(id);
  }

  between(from: string, to: string): readonly string[] {
    return this.ids().slice(this.indexOf(from), this.indexOf(to) + 1);
  }

  drawnIds(): readonly string[] {
    return this.shown.drawn.map((item) => item.id);
  }

  /** One window of slack above and one below what is seen, so a step of up to a page never shows an empty row. */
  window(): ChatWindow {
    const count = this.messages.length;
    if (this.place === undefined) {
      // The running answer does not count: in this very frame its message may be taking its place.
      let start = count;
      for (let rows = 0; start > 0 && rows < 2 * this.view; ) rows += this.rowsAt((start -= 1));
      return { start, end: count, gap: 0 };
    }
    const at = this.indexOf(this.place.id);
    let start = at;
    for (let rows = 0; start > 0 && rows < this.view; ) rows += this.rowsAt((start -= 1));
    let end = at;
    for (let rows = -this.place.cut; end < count && rows < 2 * this.view; end += 1) rows += this.rowsAt(end);
    return { start, end, gap: end < count ? this.view : 0 };
  }

  /** Held at the end, with nothing new: there is nothing to say. */
  get isStill(): boolean {
    return this.held?.fromEnd === true && this.newRows() === 0;
  }

  /** The rows that came while one reads further up. */
  newRows(): number {
    if (this.place === undefined) return 0;
    let rows = this.rowsAt(this.messages.length) - this.left.running;
    for (let i = this.left.messages; i < this.messages.length; i += 1) rows += this.rowsAt(i);
    return Math.max(0, rows);
  }

  /**
   * What the frame really drew, before it is painted. `view` is the height of the window without the line below it,
   * `free` what is left of it now. Returns the row at which the column has to begin, counted from the window's top.
   */
  layout(drawn: readonly DrawnItem[], columnRows: number, view: number, free: number): number {
    const top = this.topOf(drawn, columnRows, view, free);
    this.shown = { drawn, top };
    this.isMoving = false;
    return top;
  }

  private topOf(drawn: readonly DrawnItem[], columnRows: number, view: number, free: number): number {
    const runningBefore = this.rowsAt(this.messages.length);
    for (const { id, rows } of drawn) this.heights.set(id, { key: this.key, rows });
    this.view = Math.max(1, view);
    this.followTheFinishedAnswer(runningBefore);
    if (this.rowsAt(this.messages.length) > 0) this.messagesWhileRunning = this.messages.length;
    const { place } = this;
    if (place === undefined) return free - columnRows;
    let at = drawn.findIndex((item) => item.id === place.id);
    if (at < 0) return free - columnRows; // the next frame draws it
    let item = drawn[at]!;
    let cut = place.key === this.key || place.of === 0 ? place.cut : Math.round((place.cut * item.rows) / place.of);
    while (cut >= item.rows && at + 1 < drawn.length) {
      cut -= item.rows;
      item = drawn[(at += 1)]!;
    }
    if (this.held === undefined && this.isEnd(this.indexOf(item.id), cut)) {
      this.place = undefined;
      return free - columnRows;
    }
    this.place = { id: item.id, cut, of: item.rows, key: this.key };
    return -(item.top + cut);
  }

  /** The running answer became a message: who reads in it goes on at the same row of the message. */
  private followTheFinishedAnswer(runningBefore: number): void {
    if (this.rowsAt(this.messages.length) > 0 || runningBefore === 0) return;
    const finished = this.messages.find((message, at) => at >= this.messagesWhileRunning && message.role === "assistant");
    if (finished === undefined) return;
    // Out of sight it is not drawn yet; it is as high as it was while it was written.
    if (this.heights.get(finished.id)?.of !== undefined || !this.heights.has(finished.id)) {
      this.heights.set(finished.id, { key: this.key, rows: runningBefore });
    }
    const { place } = this;
    if (place?.id === RUNNING_ANSWER) this.place = { ...place, id: finished.id };
    this.onFinished(finished.id);
  }
}

/** What is new under a chat that is not at its end, empty when nothing is; undefined at the end. */
export function newBelow(scroll: ChatScroll): string | undefined {
  if (scroll.atEnd || scroll.isStill) return undefined;
  const rows = scroll.newRows();
  return rows > 0 ? `${rows} new line${rows === 1 ? "" : "s"}` : "";
}

/** Which key goes down: `none` while a question or a list has the keys. */
export type WayDown = "Enter" | "Esc" | "End" | "none";

/**
 * The one line that says it. Enter would send what stands in the message box, and at a question it gives the marked
 * answer, so it is named only where it goes down. Esc stops the work while something runs. A MacBook has no End key.
 * `findKey`: who scrolls up looks for something, so the key that finds it is named there.
 */
export function belowLine(news: string, way: WayDown, findKey?: string): string {
  if (way === "none") return news === "" ? "More below" : `${news} below`;
  const find = findKey === undefined ? "" : ` \u00B7 ${findKey} finds words`;
  return `${news === "" ? "" : `${news} \u00B7 `}${way} goes down${find}`;
}
