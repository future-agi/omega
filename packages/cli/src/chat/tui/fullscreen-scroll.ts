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
import { opensNoTurn } from "../begins-with-file.js";
import type { PlaceInChat } from "./scroll-rows.js";
import type { TuiMessage } from "./types.js";

/** Rows of a text, roughly, and no more than `most`. It is asked of every message below the window, so the text is not taken apart. */
function wrappedLineCount(text: string, columns: number, most = Infinity): number {
  const contentColumns = Math.max(8, columns - 4);
  let rows = 0;
  for (let from = 0; from <= text.length && rows < most; ) {
    const end = text.indexOf("\n", from);
    const to = end < 0 ? text.length : end;
    rows += Math.max(1, Math.ceil((to - from) / contentColumns));
    from = to + 1;
  }
  return Math.min(rows, most);
}

/** A rough height for a message that was not drawn yet at this width. */
export function estimateMessageLines(m: TuiMessage, columns = 80): number {
  if (m.role === "tool") {
    if (m.toolGroup !== undefined && m.toolGroup.length > 0) {
      return Math.min(m.toolGroup.length, 10) + 2; // Explored header + verbose member rows + margin
    }
    const out = m.tool?.output ?? "";
    const bodyLines = out.length > 0 ? wrappedLineCount(out, columns, 10) : 0;
    return bodyLines + 5; // card border (2) + header + summary + a margin
  }
  const text = m.text ?? "";
  return wrappedLineCount(text, columns) + 2; // speaker header + wrapped body + top margin
}

/** The answer that is being written, as the last thing in the column. It is always drawn; without text it has no rows. */
export const RUNNING_ANSWER = "running-answer";

/** The star and the words beside it, as the first thing in the column: they scroll away with the chat, and come back with it. */
export const CHAT_START: TuiMessage = { id: "chat-start", role: "system", text: "" };

const withStart = new WeakMap<readonly TuiMessage[], readonly TuiMessage[]>();
/** The chat with its start before it. The same list gives the same list again, so nobody takes it for a change. */
export function fromTheStart(messages: readonly TuiMessage[]): readonly TuiMessage[] {
  const known = withStart.get(messages) ?? [CHAT_START, ...messages];
  withStart.set(messages, known);
  return known;
}

/** What the person said to Omega. A command (`/cost`) or a line for the shell (`! ls`) stands in the chat too, also in the middle of an answer. */
const isOwnMessage = ({ role, text }: TuiMessage): boolean => role === "user" && !opensNoTurn(text);

/** The first message behind the start: it is another one in another chat. */
const firstSaid = (messages: readonly TuiMessage[]): string | undefined => messages.find(({ id }) => id !== CHAT_START.id)?.id;

/** What one frame drew, oldest first: its place in the column and its height. */
export interface DrawnItem {
  readonly id: string;
  readonly top: number;
  readonly rows: number;
  /** The empty rows above it that belong to it. */
  readonly above?: number | undefined;
  /** Its first row is only the edge of its surface, and the words begin below that. */
  readonly hasEdge?: boolean | undefined;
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
  /** It was gone to: its first row that is not empty comes to the top. Only the layout knows which one that is. */
  readonly isGoal?: true;
}

/** What stands below the chat while Omega works: the live row, with the steps or the helpers under it. */
export interface LiveBlock {
  readonly rows: number;
  /** The height of the whole window. */
  readonly window: number;
  /** Steps stand above the live row. */
  readonly hasSteps?: boolean;
  /** The words that are being written stand below them. */
  readonly hasWords?: boolean;
  /** The row of a drawn message in which its first words stand. */
  readonly firstWords?: (id: string) => number | undefined;
}

/** In a lower window the rows of the live row go back to the chat at once: there every row of it counts. */
export const KEEPS_ROWS_FROM = 24;
/** So much of the window stays empty at most. After many steps more would be free, and there the eye sees them fold in any case. */
const EMPTY_AT_MOST = 1 / 6;

interface RowsBelow {
  /** The size of the window. */
  readonly of: string;
  readonly live: number;
  /** From the top of each drawn item to the end of the chat. */
  readonly toEnd: ReadonlyMap<string, number>;
  /** The rows for the chat while no list is open and the box is one row high. */
  readonly rows: number;
  /** So many of these are taken by a list or a higher box. */
  readonly taken: number;
  /** So many of them stay empty below the text, never more than the live block took, nor more than {@link EMPTY_AT_MOST}. */
  readonly empty: number;
  readonly most: number;
  /** The row below the last one of the text. */
  readonly bottom: number;
}

/** The rows that came at the end of the chat since then; undefined when nothing of it is drawn any more. */
function rowsSince(before: ReadonlyMap<string, number>, now: ReadonlyMap<string, number>, finished: string | undefined): number | undefined {
  for (const [id, rows] of before) {
    const here = now.get(id) ?? (id === RUNNING_ANSWER && finished !== undefined ? now.get(finished) : undefined);
    if (here !== undefined) return here - rows;
  }
  return undefined;
}

export class ChatScroll {
  private messages: readonly TuiMessage[] = [];
  private index = new Map<string, number>();
  /** The places of the person's own messages, in order. */
  private own: readonly number[] = [];
  private readonly heights = new Map<string, { readonly key: string; readonly rows: number; readonly of?: WeakRef<TuiMessage> }>();
  private key = "";
  private columns = 80;
  private place: ReadingPlace | undefined;
  /** What was there when the end was left: messages, those that were known by then, and rows of the running answer. */
  private left: { readonly messages: number; readonly known: ReadonlyMap<string, number>; readonly running: number } = { messages: 0, known: new Map(), running: 0 };
  /** While somebody marks with the mouse nothing moves, also at the end. */
  private held:
    | { readonly fromEnd: boolean; readonly isByHand?: boolean; readonly isResting?: boolean }
    | undefined;
  /** What Omega's work gave back below the chat, and how much of it is still empty. */
  private below: RowsBelow | undefined;
  /** The words that were written below the steps in the last frame: their row of the window, and how many messages there were. */
  private written: { readonly row: number; readonly messages: number } | undefined;
  /** So many rows are free above a chat that is lower than the window. For which size, says `startOf`. */
  private start = 0;
  private startOf = "";
  /** What the last frame drew, and the row its column began at. */
  private shown: { readonly drawn: readonly DrawnItem[]; readonly top: number } = { drawn: [], top: 0 };
  /** The window goes elsewhere with the next frame, so what the last one drew does not say what is seen. */
  private isMoving = false;
  /**
   * So many rows each message counts on the scroll bar. A height is a guess until the message is drawn, and a bar that went with every better
   * number would jump under the hand of who scrolls. So a number stays as it was first taken, until the end is reached again.
   */
  private readonly barRows = new Map<string, number>();
  /** The rows above each message, in these numbers, and above the running answer. */
  private barSums: readonly number[] | undefined;
  /** Messages at the last frame in which the running answer had rows. */
  private messagesWhileRunning = 0;
  /** Person explicitly scrolled up while the chat still fit in the window: pin the top if incoming text overflows. */
  private pinnedAtTop = false;
  /** Viewport overflowed while pinned at the top; keep `New message` until the person scrolls down or the whole answer fits. */
  private newsNeedsScrollDown = false;

  /** `view`: rows of the window, until the first layout says it. */
  constructor(private view: number, private readonly onFinished: (id: string) => void = () => {}) {}

  /** The height of the window. */
  get rows(): number {
    return this.view;
  }

  get atEnd(): boolean {
    return this.place === undefined;
  }

  setMessages(messages: readonly TuiMessage[], columns: number, layoutKey: string): void {
    this.columns = columns;
    const key = `${columns}:${layoutKey}`;
    if (key !== this.key) this.barRows.clear();
    if (key !== this.key || messages !== this.messages) this.barSums = undefined;
    this.key = key;
    if (messages === this.messages) return;
    const before = this.messages;
    this.messages = messages;
    if (firstSaid(before) !== undefined && firstSaid(before) !== firstSaid(messages)) { this.beginsAnew(); this.heights.clear(); this.barRows.clear(); } // another chat
    this.index = new Map(messages.map((message, at) => [message.id, at]));
    this.own = messages.flatMap((message, at) => (isOwnMessage(message) ? [at] : []));
    if (this.heights.size > this.index.size + 64) {
      for (const id of this.heights.keys()) {
        if (id !== RUNNING_ANSWER && !this.index.has(id)) this.heights.delete(id);
      }
    }
    if (this.barRows.size > this.index.size + 64) {
      for (const id of this.barRows.keys()) {
        if (id !== RUNNING_ANSWER && !this.index.has(id)) this.barRows.delete(id);
      }
    }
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
    if (known?.key === this.key && (known.of === undefined || known.of.deref() === message)) return known.rows;
    if (message === undefined) return 0;
    const rows = estimateMessageLines(message, this.columns);
    this.heights.set(message.id, { key: this.key, rows, of: new WeakRef(message) });
    return rows;
  }

  private measured(id: string, rows: number): void {
    this.heights.set(id, { key: this.key, rows });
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

  private leaveEnd(): void {
    this.left = { messages: this.messages.length, known: this.index, running: this.rowsAt(this.messages.length) };
  }

  /** Scroll by `rows`, positive toward older messages. False when there was nowhere to go. */
  scrollBy(asked: number): boolean {
    if (this.held !== undefined) this.held = { fromEnd: false };
    // The empty rows below the text are the first that one scrolls over.
    const overEmpty = this.place === undefined ? Math.min(Math.max(0, asked), this.below?.empty ?? 0) : 0;
    if (overEmpty > 0) this.below = { ...this.below!, empty: this.below!.empty - overEmpty, bottom: this.below!.bottom + overEmpty };
    const rows = asked - overEmpty;
    if (rows === 0) return overEmpty > 0;
    const end = this.messages.length;
    let at: number;
    let cut: number;
    if (asked < 0) {
      this.pinnedAtTop = false;
      this.newsNeedsScrollDown = false;
    }
    if (this.place === undefined) {
      at = end;
      let shown = this.rowsAt(end);
      while (at > 0 && shown < this.view) shown += this.rowsAt((at -= 1));
      cut = shown - this.view;
      if (cut < 0) {
        if (asked > 0 && this.messages.length > 0) {
          this.pinnedAtTop = true;
          this.leaveEnd();
        }
        return overEmpty > 0; // the whole chat fits
      }
      this.leaveEnd();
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
    if (this.isEnd(at, cut)) {
      this.place = undefined;
      if (asked > 0 && this.messages.length > 0) {
        this.pinnedAtTop = true;
        this.leaveEnd();
      }
    } else {
      this.pinnedAtTop = false;
      this.place = { id: this.messages[at]?.id ?? RUNNING_ANSWER, cut, of: this.rowsAt(at), key: this.key };
    }
    return overEmpty > 0 || this.place?.id !== before?.id || this.place?.cut !== before?.cut;
  }

  /** Who goes to a message near the end sees the end as it is. */
  private givesRowsBack(): void {
    if (this.place === undefined && this.below !== undefined) this.below = { ...this.below, empty: 0 };
  }

  /** `covered`: rows of the window in which something else stands than the text. One more stays, so that nobody loses the place. */
  page(direction: "up" | "down", covered: number): void {
    const rows = fullscreenPageStep(this.view, covered + 1);
    this.scrollBy(direction === "up" ? rows : -rows);
  }

  /**
   * Puts this row of a message into the window, a third from its top. A row that is seen below the first one stays where it is. Whoever
   * holds the chat holds it at the new place. False when something moved: what stands above may turn out to be of another height than
   * was expected, so whoever asked asks again after the next layout. `covered`: rows at the top in which something else stands than the text.
   */
  show(id: string, row: number, covered = 0): boolean {
    const seen = this.shown.drawn.find((item) => item.id === id);
    if (!this.isMoving && seen !== undefined && row < seen.rows) {
      const at = this.shown.top + seen.top + row;
      if (at >= Math.max(1, covered) && at < this.view - 1) return true;
    }
    const before = this.place;
    if (this.place === undefined) this.leaveEnd();
    let at = this.indexOf(id);
    let cut = row - Math.floor(this.view / 3);
    while (cut < 0 && at > 0) cut += this.rowsAt((at -= 1));
    cut = Math.max(0, cut);
    this.held = undefined;
    this.place = this.isEnd(at, cut)
      ? undefined
      : { id: this.messages[at]?.id ?? RUNNING_ANSWER, cut, of: this.rowsAt(at), key: this.key };
    this.givesRowsBack();
    const isSame = this.place?.id === before?.id && this.place?.cut === before?.cut;
    this.isMoving ||= !isSame;
    return isSame;
  }

  /**
   * The person's newest own message that has come up to the first row of the window, by its number among them. It is there too while one
   * empty row that belongs to it still stands above it: nothing else is to be read there.
   */
  private ownAtTop(): number {
    const first = this.shown.drawn.filter((item) => item.rows > 0 && this.beginOf(item) <= Math.min(1, item.above ?? 0)).at(-1);
    if (first === undefined) return -1;
    const at = this.indexOf(first.id);
    let [from, to] = [0, this.own.length];
    while (from < to) {
      const middle = (from + to) >> 1;
      if (this.own[middle]! <= at) from = middle + 1;
      else to = middle;
    }
    return from - 1;
  }

  /** The row of the window in which a drawn message begins, without the empty rows above it. */
  private beginOf(item: DrawnItem): number {
    return item.top + this.shown.top + (item.above ?? 0);
  }

  /** Whether its first words can be seen, or stand further down: then nothing has to say them. */
  private saysItself(item: DrawnItem): boolean {
    return this.beginOf(item) + (item.hasEdge === true ? 1 : 0) >= 0;
  }

  /**
   * The own message that what is seen belongs to, once its first row is above the window: of a long one the rest can still be seen. At the
   * newest line it is the last one that counts; an older one only while the upper edge goes through it.
   */
  ownMessageAbove(): TuiMessage | undefined {
    const here = this.ownAtTop();
    const message = this.messages[this.own[here] ?? -1];
    if (message === undefined) return undefined;
    const item = this.shown.drawn.find(({ id }) => id === message.id);
    if (item !== undefined && this.saysItself(item)) return undefined;
    const isCut = item !== undefined && item.top + this.shown.top + item.rows > 0;
    return this.isFurtherUp || here === this.own.length - 1 || isCut ? message : undefined;
  }

  /** Goes to the beginning of the own message above, or of the next one; behind the last one is the end. */
  toOwnMessage(direction: "up" | "down"): void {
    const here = this.ownAtTop();
    const item = this.shown.drawn.find(({ id }) => id === this.messages[this.own[here] ?? -1]?.id);
    const isAtItsTop = item !== undefined && this.saysItself(item);
    const at = this.own[direction === "down" ? here + 1 : isAtItsTop ? here - 1 : here];
    if (at === undefined && direction === "down") return this.toEnd();
    this.goTo(at ?? 0);
  }

  /** A message with its first row in the first row of the window. */
  private goTo(at: number): void {
    if (this.place === undefined) this.leaveEnd();
    this.isMoving = true;
    this.place = this.isEnd(at, 0) ? undefined : { id: this.messages[at]?.id ?? RUNNING_ANSWER, cut: 0, of: this.rowsAt(at), key: this.key, isGoal: true };
    this.givesRowsBack();
    if (this.held !== undefined) this.held = { fromEnd: false };
  }

  /** The own message whose first row is the first of the window now, and the rows of the window that it takes. */
  ownMessageHere(): { readonly id: string; readonly rows: number } | undefined {
    const { drawn, top } = this.shown;
    const item = drawn.find(({ id }) => id === this.messages[this.own[this.ownAtTop()] ?? -1]?.id);
    return item !== undefined && this.beginOf(item) >= 0 ? { id: item.id, rows: item.top + item.rows + top } : undefined;
  }

  /** What it returns goes back to where the window stands now. */
  remember(): () => void {
    const { place, left, held, pinnedAtTop, newsNeedsScrollDown } = this;
    return () => {
      const isThere = place === undefined || place.id === RUNNING_ANSWER || this.index.has(place.id);
      this.isMoving = true;
      this.place = isThere ? place : undefined;
      this.left = left;
      this.held = held;
      this.pinnedAtTop = isThere ? pinnedAtTop : false;
      this.newsNeedsScrollDown = isThere ? newsNeedsScrollDown : false;
    };
  }

  /** Every message, and the running answer behind them. */
  ids(): readonly string[] {
    return [...this.messages.map((message) => message.id), RUNNING_ANSWER];
  }

  toEnd(): void {
    this.place = undefined;
    this.pinnedAtTop = false;
    this.newsNeedsScrollDown = false;
    if (this.held !== undefined) this.held = { fromEnd: false };
  }

  /** `stays`: whoever lets go reads on where the window stands, also when it was held at the end. */
  hold(held: boolean, stays = false, isByHand = false): void {
    if (held === (this.held !== undefined)) return;
    if (!held) {
      if (this.held!.fromEnd && !stays) this.place = undefined;
      this.held = undefined;
      return;
    }
    this.held = { fromEnd: this.place === undefined, isByHand };
    if (this.place !== undefined) return;
    const { drawn, top } = this.shown;
    const first = drawn.filter((item) => item.top + top <= 0 && item.rows > 0).at(-1) ?? drawn[0];
    if (first === undefined) return;
    this.leaveEnd();
    this.place = { id: first.id, cut: -(first.top + top), of: first.rows, key: this.key };
  }

  /** A button is held at the end: nothing moves, and what is written stands further down. */
  get isHeldByHand(): boolean {
    return this.held?.fromEnd === true && this.held.isByHand === true;
  }

  /**
   * The pointer rests while the button is held, or moves again. A button can have come up where nobody told the chat, over another window: so
   * after a while a line says that there is a new message. Returns whether that is new.
   */
  rest(isResting: boolean): boolean {
    if (this.held === undefined || !this.isHeldByHand || (this.held.isResting ?? false) === isResting) return false;
    this.held = { ...this.held, isResting };
    return true;
  }

  /** What is read has moved by so many rows within its message: the window goes with it, so that it stays where it is on the screen. */
  follow(rows: number): void {
    const { place } = this;
    if (place === undefined || rows === 0) return;
    let at = this.indexOf(place.id);
    let cut = place.cut + rows;
    while (cut < 0 && at > 0) cut += this.rowsAt((at -= 1));
    // The next layout carries it on into the messages below. Not to the end: what is held there would run away with the next line.
    // Rows that are free above the chat stay free.
    this.place = { id: this.messages[at]?.id ?? RUNNING_ANSWER, cut: Math.max(-this.start, cut), of: this.rowsAt(at), key: this.key };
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
    // While a button is held at the end no row comes over the words that somebody marks there.
    return this.isHeldByHand || (this.held?.fromEnd === true && this.newRows() === 0);
  }

  /** Whether the window stands further up than the end, as one sees it: the scroll bar is there, and only the text moves. */
  get isUp(): boolean {
    return this.isFurtherUp || (this.held?.isResting === true && this.newRows() > 0);
  }

  /** Whether a line says that there is a new message. */
  get saysNews(): boolean {
    return this.isUp && this.firstNews() !== undefined;
  }

  /** Whether somebody reads further up. */
  private get isFurtherUp(): boolean {
    return !this.atEnd && !this.isStill;
  }

  /**
   * The first thing that Omega said since the end was left: an answer that is finished, or one that began. Not one that only grows, no steps, and
   * nothing that the person wrote.
   */
  private firstNews(): string | undefined {
    const { known, running } = this.left;
    let first = running === 0 && this.rowsAt(this.messages.length) > 0 ? RUNNING_ANSWER : undefined;
    // What came since stands at the end. In a chat of 10,000 steps nothing before that is asked.
    for (let at = this.messages.length - 1; at >= 0; at -= 1) {
      const { id, role, text, failedTurn, trouble } = this.messages[at]!;
      if (known.has(id)) break;
      if ((role === "assistant" && text.trim() !== "") || failedTurn !== undefined || trouble !== undefined) first = id;
    }
    return first;
  }

  /** Whose beginning stands in the window or above it is read already: that is not new any more. */
  private seeNews(): void {
    if (!this.isFurtherUp || this.held !== undefined) return;
    const id = this.firstNews();
    const item = id === undefined ? undefined : this.shown.drawn.find((one) => one.id === id && one.rows > 0);
    if (item === undefined) return;
    if (this.newsNeedsScrollDown) {
      if (item.top + this.shown.top + item.rows <= this.view) {
        this.newsNeedsScrollDown = false;
        this.leaveEnd();
      }
      return;
    }
    if (this.beginOf(item) < this.view) this.leaveEnd();
  }

  /** The rows above each message as they count on the scroll bar. */
  private sumsOfBar(): readonly number[] {
    if (this.barSums !== undefined) return this.barSums;
    const sums = [0];
    for (const [at, { id }] of this.messages.entries()) {
      const rows = this.barRows.get(id) ?? this.rowsAt(at);
      this.barRows.set(id, rows);
      sums.push(sums[at]! + rows);
    }
    return (this.barSums = sums);
  }

  /** Where one reads in the whole chat, in rows; undefined at the end. */
  placeInAll(): PlaceInChat | undefined {
    const { place } = this;
    if (place === undefined) return undefined;
    const [sums, at, running] = [this.sumsOfBar(), this.indexOf(place.id), this.rowsAt(this.messages.length)];
    const all = sums.at(-1)! + running;
    // Within a message by its share: so the bar goes on evenly through one that was guessed wrong.
    const part = Math.min(1, place.cut / Math.max(1, this.rowsAt(at)));
    return { above: sums[at]! + part * ((sums[at + 1] ?? all) - sums[at]!), all, seen: this.view };
  }

  /** Goes to this part of the way from the beginning (0) to the end (1), as the scroll bar counts it. */
  toPart(part: number): void {
    if (part >= 1) return this.toEnd();
    if (this.place === undefined) this.leaveEnd();
    const sums = this.sumsOfBar();
    const above = part * Math.max(0, sums.at(-1)! + this.rowsAt(this.messages.length) - this.view);
    let [at, to] = [0, this.messages.length];
    while (at < to) {
      const middle = (at + to + 1) >> 1;
      if (sums[middle]! <= above) at = middle;
      else to = middle - 1;
    }
    const of = this.rowsAt(at);
    const isRunning = at === this.messages.length;
    const cut = Math.floor(isRunning ? above - sums[at]! : (of * (above - sums[at]!)) / Math.max(1, sums[at + 1]! - sums[at]!));
    // Its height can be a guess. The layout then puts it at the same part of the height it has, as it does in another width.
    this.place = this.isEnd(at, cut) ? undefined : { id: this.messages[at]?.id ?? RUNNING_ANSWER, cut, of, key: "" };
    this.isMoving = true;
    this.givesRowsBack();
    if (this.held !== undefined) this.held = { fromEnd: false };
  }

  /** The rows that came while one reads further up. */
  newRows(): number {
    if (this.place === undefined) return 0;
    let rows = this.rowsAt(this.messages.length) - this.left.running;
    for (let i = this.left.messages; i < this.messages.length; i += 1) rows += this.rowsAt(i);
    return Math.max(0, rows);
  }

  /**
   * What the frame really drew, before it is painted. `view` is the height of the window. `live` is what stands below it; without that the chat
   * takes every row at once. Returns the row at which the column has to begin, counted from the window's top.
   */
  layout(drawn: readonly DrawnItem[], columnRows: number, view: number, live?: LiveBlock): number {
    const top = this.topOf(drawn, columnRows, view, live);
    this.shown = { drawn, top };
    this.isMoving = false;
    this.seeNews();
    // Nobody sees the bar now, so the next one may begin with better numbers.
    if (this.place === undefined && this.barRows.size > 0) {
      this.barSums = undefined;
      this.barRows.clear();
    }
    return top;
  }

  /** The row of the window in which the words stand that are being written below the steps: the hook says it when they are laid out. */
  wordsStandAt(row: number | undefined): void {
    // When the steps have gone the row is still wanted: the answer comes with this picture or one of the next.
    if (row !== undefined) this.written = { row, messages: this.messages.length };
  }

  private beginsAnew(): void {
    [this.start, this.written, this.pinnedAtTop, this.newsNeedsScrollDown] = [0, undefined, false, false];
  }

  /**
   * The words below the steps have turned out to be the answer: the steps go, and it stands in the chat. Somebody reads it already, so its first
   * row stays where it is, and what stands above the steps comes down to it.
   */
  private holdAnswer(drawn: readonly DrawnItem[], columnRows: number, free: number, live: LiveBlock | undefined): void {
    const { written } = this;
    if (written === undefined) return;
    if (live?.hasSteps === true) {
      // A step followed, so they were a sentence between two steps, and now they are one of the steps.
      if (live.hasWords !== true) this.written = undefined;
      return;
    }
    const isRunning = this.rowsAt(this.messages.length) > 0;
    const since = this.messages.slice(written.messages);
    const id = isRunning ? RUNNING_ANSWER : since.find(({ role }) => role === "assistant")?.id;
    const item = drawn.find((one) => one.id === id);
    if (this.place === undefined && item === undefined && !since.some(isOwnMessage)) return;
    this.written = undefined;
    if (this.place !== undefined || item === undefined) return;
    const top = written.row - item.top - (live?.firstWords?.(item.id) ?? item.above ?? 0);
    this.start = Math.max(0, top);
    if (this.below === undefined) return;
    const bottom = Math.min(free, top + columnRows);
    const empty = free - bottom;
    this.below = { ...this.below, bottom, empty, most: Math.max(this.below.most, empty) };
  }

  /** At the end: a chat that is lower than the window begins at its top or where it was put, and the start at the top as long as it stands there alone. */
  private endOf(drawn: readonly DrawnItem[], columnRows: number, free: number): number {
    const isStartAlone = drawn.every(({ id, rows }) => id === CHAT_START.id || rows === 0);
    if (isStartAlone) this.beginsAnew();
    const rows = this.below?.bottom ?? free;
    // After a high list has closed too little can be drawn for the higher window. The older messages come with the next picture.
    const isWhole = drawn[0]?.id === (this.messages[0]?.id ?? RUNNING_ANSWER);
    const top = isStartAlone ? 0 : columnRows <= rows && isWhole ? Math.min(this.start, rows - columnRows) : rows - columnRows;
    // What was pushed up does not come down again, but for a list that closes.
    if ((this.below?.taken ?? 0) === 0) this.start = Math.max(0, top);
    return top;
  }

  /**
   * When an answer is finished, what stood below the chat leaves. Its rows stay empty until new text takes them: nobody's text goes down for
   * that. Counted anew when the window gets another size and while one reads further up.
   */
  private keepRows(drawn: readonly DrawnItem[], columnRows: number, free: number, live: LiveBlock | undefined, finished: string | undefined): void {
    if (live === undefined || live.window < KEEPS_ROWS_FROM) {
      this.below = undefined;
      return;
    }
    const before = this.below;
    const of = `${this.key} ${live.window}`;
    const toEnd = new Map(drawn.filter(({ rows }) => rows > 0).map(({ id, top }) => [id, columnRows - top]));
    const isAtEnd = this.place === undefined || this.held?.fromEnd === true;
    const came = isAtEnd && before?.of === of ? rowsSince(before.toEnd, toEnd, finished) : undefined;
    if (before === undefined || came === undefined) {
      this.below = { of, live: live.rows, toEnd, rows: free, taken: 0, empty: 0, most: live.rows, bottom: free };
      return;
    }
    const gone = before.live - live.rows;
    const rows = Math.max(free, before.rows + gone);
    const taken = rows - free;
    const limit = Math.floor(live.window * EMPTY_AT_MOST);
    // Below an answer whose row was held there can be more than that, until it has grown into them.
    const most = Math.max(before.empty, Math.min(limit, Math.max(before.live, before.empty === 0 ? 0 : before.most)));
    // The live block has left, or is lower now: the text stays where it stood. Else what is new takes the empty rows, and so does the live row.
    const stood = before.bottom + (gone > 0 ? came : Math.max(0, came));
    const empty = Math.min(most, Math.max(0, gone > 0 ? rows - stood : before.empty + gone - Math.max(0, came)));
    // A list that opens, or a higher box, takes them first. What it had pushed up goes down again with it, and not before.
    const isHeld = taken > 0 && taken === before.taken && (gone > 0 || before.bottom < before.rows - Math.max(before.taken, before.empty));
    const bottom = Math.min(free, rows - empty, isHeld ? Math.max(stood, free - limit) : free);
    this.below = { of, live: live.rows, toEnd, rows, taken, empty, most, bottom };
  }

  private topOf(drawn: readonly DrawnItem[], columnRows: number, view: number, live: LiveBlock | undefined): number {
    const runningBefore = this.rowsAt(this.messages.length);
    for (const { id, rows } of drawn) this.measured(id, rows);
    this.view = Math.max(1, view);
    this.keepRows(drawn, columnRows, view, live, this.followTheFinishedAnswer(runningBefore));
    const size = `${this.key} ${live?.window ?? 0}`;
    if (size !== this.startOf) this.beginsAnew();
    this.startOf = size;
    this.holdAnswer(drawn, columnRows, view, live);
    if (this.rowsAt(this.messages.length) > 0) this.messagesWhileRunning = this.messages.length;
    let { place } = this;
    if (place === undefined && this.pinnedAtTop && !this.isEnd(0, 0)) {
      place = { id: this.messages[0]?.id ?? RUNNING_ANSWER, cut: 0, of: this.rowsAt(0), key: this.key };
      this.place = place;
      this.pinnedAtTop = false;
      this.newsNeedsScrollDown = true;
    }
    if (place === undefined) return this.endOf(drawn, columnRows, view);
    let at = drawn.findIndex((item) => item.id === place.id);
    if (at < 0) return this.endOf(drawn, columnRows, view); // the next frame draws it
    let item = drawn[at]!;
    let cut = place.isGoal === true ? (item.above ?? 0) : place.key === this.key || place.of === 0 ? place.cut : Math.round((place.cut * item.rows) / place.of);
    while (cut >= item.rows && at + 1 < drawn.length) {
      cut -= item.rows;
      item = drawn[(at += 1)]!;
    }
    if (this.held === undefined && this.isEnd(this.indexOf(item.id), cut)) {
      this.place = undefined;
      return this.endOf(drawn, columnRows, view);
    }
    this.place = { id: item.id, cut, of: item.rows, key: this.key };
    return -(item.top + cut);
  }

  /** The running answer became a message: who reads in it goes on at the same row of the message. Returns that message. */
  private followTheFinishedAnswer(runningBefore: number): string | undefined {
    if (this.rowsAt(this.messages.length) > 0 || runningBefore === 0) return undefined;
    const finished = this.messages.find((message, at) => at >= this.messagesWhileRunning && message.role === "assistant");
    if (finished === undefined) return undefined;
    // Out of sight it is not drawn yet; it is as high as it was while it was written.
    if (this.heights.get(finished.id)?.of !== undefined || !this.heights.has(finished.id)) {
      this.measured(finished.id, runningBefore);
    }
    const { place } = this;
    if (place?.id === RUNNING_ANSWER) this.place = { ...place, id: finished.id };
    this.onFinished(finished.id);
    return finished.id;
  }
}

/**
 * Rows PageUp and PageDown move. A view of three rows has no room for the usual overlap: a page moved
 * one row there, the same as an arrow key. It keeps one row instead.
 */
export function fullscreenPageStep(viewRows: number, overlap: number): number {
  return Math.max(1, viewRows - (viewRows <= overlap + 1 ? 1 : overlap));
}
