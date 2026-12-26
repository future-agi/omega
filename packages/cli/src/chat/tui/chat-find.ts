/**
 * Finding words in the full-screen chat: the nearest place further up from where one reads, the next ones with Up and Down.
 *
 * Only the messages around the window are laid out, and only laid-out text is what a person sees (Markdown signs are gone, long
 * outputs are folded). So a message that may hold the words is brought into the window first and looked through there, and
 * the search goes on when it turns out not to show them.
 */
import { bidiVisualText } from "./bidi.js";
import { placesOf, type DrawnRows, type TextPoint } from "./drawn-text.js";
import type { TuiMessage } from "./types.js";

/** Layouts that a message gets to be drawn. */
const LAYOUTS_TO_WAIT = 4;

/** What the search needs to know about the scrolling chat. */
export interface SearchedChat {
  readonly messages: () => readonly TuiMessage[];
  /** Every message in order, and the running answer behind them. */
  readonly ids: () => readonly string[];
  /** Its drawn text; undefined when it is not laid out. */
  readonly textOf: (id: string) => DrawnRows | undefined;
  /** The message and its row at the last row of the window. */
  readonly lastSeen: () => { readonly id: string; readonly row: number } | undefined;
  /** Puts this row of a message into the window. True when it was there, false when something had to move for it. */
  readonly show: (id: string, row: number) => boolean;
  /** What it returns goes back to where the window stands now. */
  readonly remember: () => () => void;
  /** Nothing that arrives moves the chat meanwhile. `stays`: it is let go where it stands, not at its end. */
  readonly hold: (held: boolean, stays?: boolean) => void;
  readonly mark: (from: TextPoint | undefined, to: TextPoint | undefined) => void;
}

export interface FindState {
  readonly words: string;
  /** `folded`: only in a part of a message that is not shown. `top`, `end`: there is no further place in that direction. `only`: in none. */
  readonly result:
    | "nothing asked"
    | "looking"
    | "found"
    | "only"
    | "none"
    | "folded"
    | "top"
    | "end";
}

interface Place {
  readonly from: TextPoint;
  readonly to: TextPoint;
}

interface Search {
  /** The message that is looked at, by its place in the chat. */
  at: number;
  readonly step: 1 | -1;
  /** Only what lies beyond this point counts. */
  readonly beyond: TextPoint;
  /** Goes back to the view before this search. */
  readonly back: () => void;
  waited: number;
  readonly onNone: () => void;
}

const textsOf = (message: TuiMessage): string[] => {
  const texts: string[] = [];
  textsIn(message, texts);
  return texts;
};

const NOTHING: FindState = { words: "", result: "nothing asked" };
const NOT_IN_WORDS = /[^\p{L}\p{N}]+/gu;
/** Fields of a message that are for Omega itself and never drawn. */
const UNSEEN = new Set(["id", "raw", "call", "outputPath", "path"]);

function textsIn(value: unknown, into: string[]): void {
  if (typeof value === "string") into.push(value);
  else if (Array.isArray(value)) for (const one of value) textsIn(one, into);
  else if (value !== null && typeof value === "object")
    for (const [key, one] of Object.entries(value)) if (!UNSEEN.has(key)) textsIn(one, into);
}

const lettersOf = (text: string): string =>
  text.normalize("NFC").toLowerCase().replace(NOT_IN_WORDS, "");

export class ChatFind {
  private state = NOTHING;
  private readonly listeners = new Set<() => void>();
  private search: Search | undefined;
  private place: Place | undefined;
  /** Where the person read when the search was opened. */
  private origin: { readonly point: TextPoint; readonly back: () => void } | undefined;
  /** A message holds the words and does not show them. */
  private isFolded = false;
  /** In how many more layouts the place may be put into the window again. */
  private toSettle = 0;
  /** The letters of every message, for as long as the search is open. */
  private letters = new WeakMap<TuiMessage, string>();

  constructor(private readonly chat: SearchedChat) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  readonly snapshot = (): FindState => this.state;

  get isOpen(): boolean {
    return this.origin !== undefined;
  }

  open(): void {
    if (this.isOpen) return;
    const seen = this.chat.lastSeen();
    this.chat.hold(true);
    this.origin = {
      point: { id: seen?.id ?? "", row: seen?.row ?? 0, col: Number.MAX_SAFE_INTEGER },
      back: this.chat.remember(),
    };
    this.say(NOTHING);
  }

  /** The view stays at the place that was found, and goes back when there is none. */
  close(): void {
    const { origin } = this;
    if (origin === undefined) return;
    const isFound = this.place !== undefined;
    if (!isFound) origin.back();
    this.origin = undefined;
    this.search = undefined;
    this.letters = new WeakMap();
    this.at(undefined);
    this.chat.hold(false, isFound);
    this.say(NOTHING);
  }

  type(words: string): void {
    const { origin } = this;
    if (origin === undefined || words === this.state.words) return;
    this.search = undefined;
    this.at(undefined);
    if (words.trim() === "") {
      origin.back();
      this.say({ words, result: "nothing asked" });
      return;
    }
    this.say({ words, result: "looking" });
    this.isFolded = false;
    const none = (): void => {
      origin.back();
      this.say({ words, result: this.isFolded ? "folded" : "none" });
    };
    this.look(origin.point, -1, origin.back, () => this.look(origin.point, 1, origin.back, none));
  }

  /** The next place, `up` for an older one. */
  next(up: boolean): void {
    const { place } = this;
    if (place === undefined || this.search !== undefined) return;
    this.look(up ? place.from : place.to, up ? -1 : 1, this.chat.remember(), () => {
      this.bring(place.from); // somebody may have scrolled away from it
      const none = up ? "top" : "end";
      this.say({ words: this.state.words, result: this.isOnly(place) ? "only" : none });
    });
  }

  /** After every layout: the message that was asked for may be drawn now, or the place that was found stand elsewhere than expected. */
  placed(): void {
    if (this.search === undefined && this.toSettle === 0) return;
    queueMicrotask(() => {
      if (this.search !== undefined) this.goOn();
      else if (this.place !== undefined && this.toSettle > 0)
        this.bring(this.place.from, this.toSettle - 1);
    });
  }

  /** Once it is seen it is left alone: whoever scrolls on is not taken back. */
  private bring(place: TextPoint, again = LAYOUTS_TO_WAIT): void {
    this.toSettle = this.chat.show(place.id, place.row) ? 0 : again;
  }

  /** The text stands in other rows now: the words are looked for again, from the end of the same message. */
  rowsChanged(): void {
    const { place, origin } = this;
    if (place === undefined || origin === undefined) return;
    this.at(undefined);
    const point = { id: place.to.id, row: Number.MAX_SAFE_INTEGER, col: Number.MAX_SAFE_INTEGER };
    this.look(point, -1, origin.back, () => this.say({ words: this.state.words, result: "none" }));
  }

  /** The running answer became this message. */
  renamed(before: string, after: string): void {
    const point = (one: TextPoint): TextPoint => (one.id === before ? { ...one, id: after } : one);
    if (this.origin !== undefined)
      this.origin = { ...this.origin, point: point(this.origin.point) };
    if (this.place !== undefined)
      this.at({ from: point(this.place.from), to: point(this.place.to) });
  }

  private look(beyond: TextPoint, step: 1 | -1, back: () => void, onNone: () => void): void {
    const at = this.chat.ids().indexOf(beyond.id);
    this.search = {
      at: at < 0 ? (step < 0 ? this.chat.ids().length - 1 : 0) : at,
      step,
      beyond,
      back,
      waited: 0,
      onNone,
    };
    this.goOn();
  }

  private goOn(): void {
    const { search } = this;
    if (search === undefined) return;
    const { step, beyond } = search;
    const ids = this.chat.ids();
    const messages = this.chat.messages();
    for (; search.at >= 0 && search.at < ids.length; search.at += step, search.waited = 0) {
      const id = ids[search.at]!;
      const rows = this.chat.textOf(id);
      if (rows === undefined) {
        const message = messages[search.at];
        if (message === undefined || !this.mayShow(message) || search.waited >= LAYOUTS_TO_WAIT)
          continue;
        search.waited += 1;
        this.chat.show(id, 0);
        return; // the next layout goes on
      }
      const places = this.placesIn(rows).filter(({ from, to }) =>
        id !== beyond.id ? true : step < 0 ? isBefore(to, beyond) : isBefore(beyond, from),
      );
      const found = step < 0 ? places.at(-1) : places[0];
      if (found === undefined) {
        this.isFolded ||= places.length === 0 && this.holds(messages[search.at]);
        continue;
      }
      this.search = undefined;
      this.bring({ id, ...found.from });
      const place = { from: { id, ...found.from }, to: { id, ...found.to } };
      this.at(place);
      this.say({ words: this.state.words, result: this.isOnly(place) ? "only" : "found" });
      return;
    }
    this.search = undefined;
    search.back();
    search.onNone();
  }

  /** Its message shows the words once, and no other can. Whoever is told so need not look for more. */
  private isOnly({ from: { id } }: Place): boolean {
    const running = this.chat.ids().at(-1)!;
    const shown = [...new Set([id, running])].map((one) => this.chat.textOf(one));
    let count = 0;
    for (const rows of shown) count += rows === undefined ? 2 : this.placesIn(rows).length;
    return (
      count === 1 &&
      this.chat.messages().every((message) => message.id === id || !this.mayShow(message))
    );
  }

  private placesIn(rows: DrawnRows): ReturnType<typeof placesOf> {
    const { words } = this.state;
    const places = placesOf(rows, words);
    // Hebrew and Arabic are drawn in the order in which they are seen.
    const seen = bidiVisualText(words);
    return places.length > 0 || seen === words ? places : placesOf(rows, seen);
  }

  /** Whether it is worth drawing: its letters hold those of the words, whatever Markdown stands between them. */
  private mayShow(message: TuiMessage): boolean {
    let letters = this.letters.get(message);
    if (letters === undefined)
      this.letters.set(message, (letters = lettersOf(textsOf(message).join(" "))));
    const wanted = lettersOf(this.state.words);
    return wanted === "" ? this.holds(message) : letters.includes(wanted);
  }

  private holds(message: TuiMessage | undefined): boolean {
    const wanted = this.state.words.trim().toLowerCase();
    return (
      message !== undefined && textsOf(message).some((text) => text.toLowerCase().includes(wanted))
    );
  }

  private at(place: Place | undefined): void {
    this.place = place;
    this.chat.mark(place?.from, place?.to);
  }

  private say(state: FindState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

const isBefore = (
  a: { readonly row: number; readonly col: number },
  b: { readonly row: number; readonly col: number },
): boolean => (a.row !== b.row ? a.row < b.row : a.col < b.col);
