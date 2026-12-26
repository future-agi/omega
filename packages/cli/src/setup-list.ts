/**
 * A list to pick from and a field to fill in, for a command that runs at a terminal without the chat's screen (`omega setup`). Up and Down
 * move, Enter takes the marked line, Esc goes one step back, typing filters where there is much to pick from. Every key is read by one
 * reader that stays from the first screen to the last, so nothing that is typed between two screens is printed by the terminal or lost.
 */
import { writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { isatty } from "node:tty";
import { looksLikeTypedKey, mayBePieceOfKey } from "./chat/credential-value.js";
import { regExpReplace, regExpTest } from "./own-fields.js";

export const LIST_HINT = "Enter chooses · Esc back";
export const FIELD_HINT = "Enter goes on · Esc back";
const MARKED = "❯ ";
const UNMARKED = "  ";

export type TerminalKey =
  | { readonly kind: "up" | "down" | "enter" | "back" | "stop" | "erase" | "clear" }
  /** `pasted`: it came in one piece between the marks of a paste. */
  | { readonly kind: "text"; readonly text: string; readonly pasted: boolean };

const PASTE = /\u001b\[200~([\s\S]*?)(?:\u001b\[201~|$)/u;
const SEQUENCE = /^\u001b(?:\[[0-?]*[ -/]*[@-~]|O[A-Za-z])/u;

/** The keys in one read of the terminal, in their order. */
export function terminalKeys(read: string): readonly TerminalKey[] {
  const keys: TerminalKey[] = [];
  let rest = read;
  while (rest !== "") {
    const paste = PASTE.exec(rest);
    if (paste !== null && paste.index === 0) {
      keys.push({ kind: "text", text: paste[1]!, pasted: true });
      rest = rest.slice(paste[0].length);
      continue;
    }
    const sequence = SEQUENCE.exec(rest)?.[0];
    if (sequence !== undefined) {
      if (regExpTest(/A$/u, sequence)) keys.push({ kind: "up" });
      else if (regExpTest(/B$/u, sequence)) keys.push({ kind: "down" });
      rest = rest.slice(sequence.length); // another key of the terminal is no text
      continue;
    }
    const plain = /^[^\u0000-\u001f\u007f]+/u.exec(rest)?.[0];
    if (plain !== undefined) {
      keys.push({ kind: "text", text: plain, pasted: false });
      rest = rest.slice(plain.length);
      continue;
    }
    const sign = rest[0]!;
    if (sign === "\r" || sign === "\n") keys.push({ kind: "enter" });
    else if (sign === "\u001b") keys.push({ kind: "back" });
    else if (sign === "\u0003" || sign === "\u0004") keys.push({ kind: "stop" });
    else if (sign === "\u007f" || sign === "\b") keys.push({ kind: "erase" });
    else if (sign === "\u0015") keys.push({ kind: "clear" });
    else if (sign === "\u0010") keys.push({ kind: "up" });
    else if (sign === "\u000e") keys.push({ kind: "down" });
    rest = rest.slice(1);
  }
  return keys;
}

/** What a screen reads from and writes to: the terminal, or a stand-in for it. */
export interface ListTerminal {
  readonly input: NodeJS.EventEmitter & {
    readonly isTTY?: boolean;
    readonly isRaw?: boolean;
    setRawMode?(mode: boolean): unknown;
    resume(): unknown;
    pause(): unknown;
  };
  readonly output: NodeJS.EventEmitter & {
    readonly columns?: number;
    readonly rows?: number;
    readonly fd?: number;
    write(text: string): unknown;
  };
}

export interface ListLine<T> {
  readonly value: T;
  readonly words: string;
  /** Also found by typing one of these. */
  readonly alsoCalled?: readonly string[];
}

/** Ctrl+C or Ctrl+D, or the terminal went away. */
export type Stopped = { readonly kind: "stopped" };
export type Back = { readonly kind: "back" };
export type Picked<T> = { readonly kind: "picked"; readonly value: T } | Back | Stopped;
export type Filled = { readonly kind: "filled"; readonly text: string } | Back | Stopped;

const PASTE_MARKS_ON = "\u001b[?2004h";
const PASTE_MARKS_OFF = "\u001b[?2004l";
const CURSOR_OFF = "\u001b[?25l";
const CURSOR_ON = "\u001b[?25h";
/** A long key does not fill the row. */
const DOTS = 40;
/** Text is easier to read in rows that are not too long. */
const TEXT_COLUMNS = 100;
/** What came in one piece waits this long unseen in an open field: the rest of a key may follow and say what it is. */
const PASTE_REST_MS = 150;
/** Faster than fingers. */
const BURST_MS = 15;
/** An Enter that was pressed for the screen before does not answer this one. */
const SETTLES_MS = 120;

const dotsFor = (text: string): string => "•".repeat(Math.min(Array.from(text).length, DOTS));
const withoutBreaks = (text: string): string => regExpReplace(text, /[\u0000-\u001f\u007f]+/gu, "");

/** `text` in rows of at most `width` signs, broken between words. */
export function wordRows(text: string, width: number): readonly string[] {
  const rows: string[] = [];
  let row = "";
  for (const word of text.split(/\s+/u).filter((part) => part !== "")) {
    if (row !== "" && row.length + 1 + word.length > width) {
      rows.push(row);
      row = "";
    }
    row = row === "" ? word : `${row} ${word}`;
  }
  return row === "" ? rows : [...rows, row];
}

/** The lines that hold `typed`: first the one that is called so, then those that begin with it, each group in the order of the list. */
export function linesFor<T>(lines: readonly ListLine<T>[], typed: string): readonly ListLine<T>[] {
  const needle = typed.trim().toLowerCase();
  if (needle === "") return lines;
  const place = ({ words, alsoCalled = [] }: ListLine<T>): number => {
    const names = [words, ...alsoCalled].map((name) => name.toLowerCase());
    if (names.includes(needle)) return 0;
    return names.some((name) => name.startsWith(needle))
      ? 1
      : names.some((name) => name.includes(needle))
        ? 2
        : 3;
  };
  return [0, 1, 2].flatMap((wanted) => lines.filter((line) => place(line) === wanted));
}

/** The rows of `lines` around the marked one that fit into `room`. */
export function shownRows(
  count: number,
  marked: number,
  room: number,
): { readonly from: number; readonly to: number } {
  const size = Math.min(count, Math.max(1, room));
  const from = Math.min(Math.max(0, marked - Math.floor(size / 2)), count - size);
  return { from, to: from + size };
}

/** Holds the terminal from the first screen to {@link SetupScreens.end}. */
export class SetupScreens {
  private readonly terminal: ListTerminal;
  private readonly wasRaw: boolean;
  private drawn = 0;
  private onKeys: ((keys: readonly TerminalKey[]) => void) | undefined;
  private redraw: (() => void) | undefined;
  private isOver = false;
  private isPasting = "";
  private readonly decoder = new StringDecoder("utf8");
  private readonly now: () => number;

  constructor(
    terminal: ListTerminal = { input: process.stdin, output: process.stdout },
    now: () => number = Date.now,
  ) {
    this.terminal = terminal;
    this.now = now;
    this.wasRaw = terminal.input.isRaw === true;
    terminal.input.setRawMode?.(true);
    terminal.input.on("data", this.read);
    terminal.input.on("end", this.gone);
    terminal.input.on("close", this.gone);
    terminal.output.on("resize", this.resized);
    process.on("exit", this.end);
    process.on("SIGCONT", this.continued);
    terminal.input.resume();
    this.order(PASTE_MARKS_ON + CURSOR_OFF);
  }

  /** Gives the terminal back as it was. Safe to call twice. */
  readonly end = (): void => {
    if (this.isOver) return;
    this.isOver = true;
    const { input, output } = this.terminal;
    input.off("data", this.read);
    input.off("end", this.gone);
    input.off("close", this.gone);
    output.off("resize", this.resized);
    process.off("exit", this.end);
    process.off("SIGCONT", this.continued);
    input.setRawMode?.(this.wasRaw);
    input.pause();
    this.order(PASTE_MARKS_OFF + CURSOR_ON);
  };

  private readonly read = (chunk: Buffer | string): void => {
    let text = this.isPasting + (typeof chunk === "string" ? chunk : this.decoder.write(chunk));
    this.isPasting = "";
    // A long paste comes in several reads.
    const start = text.lastIndexOf("\u001b[200~");
    if (start >= 0 && !text.slice(start).includes("\u001b[201~")) {
      this.isPasting = text.slice(start);
      text = text.slice(0, start);
    }
    if (text !== "") this.onKeys?.(terminalKeys(text));
  };

  private readonly gone = (): void => this.onKeys?.([{ kind: "stop" }]);

  private readonly resized = (): void => {
    this.redraw?.();
  };

  /** After Ctrl+Z and `fg` the terminal is as the shell left it. */
  private readonly continued = (): void => {
    this.terminal.input.setRawMode?.(false);
    this.terminal.input.setRawMode?.(true);
    this.order(PASTE_MARKS_ON + CURSOR_OFF);
    this.drawn = 0;
    this.redraw?.();
  };

  private get columns(): number {
    return Math.max(20, this.terminal.output.columns ?? 80);
  }

  private noteRows(note: string | undefined): readonly string[] {
    return note === undefined ? [] : wordRows(note, Math.min(this.columns - 1, TEXT_COLUMNS));
  }

  /**
   * Writes `rows` over the ones of before. No row is wider than the window, so each is one row of the terminal. A line end closes the
   * last one too: what Omega prints is looked through for keys, and a word that could go on is held back until then.
   */
  private draw(rows: readonly string[]): void {
    const cut = rows.map((row) =>
      Array.from(row)
        .slice(0, this.columns - 1)
        .join(""),
    );
    this.terminal.output.write(`${this.toStart()}${cut.join("\r\n")}\r\n`);
    this.drawn = rows.length;
  }

  private clear(): void {
    this.order(this.toStart());
    this.drawn = 0;
  }

  /**
   * What tells the terminal something and shows nothing goes to the terminal itself: behind the look for keys its last sign would come
   * after the next text of somebody else.
   */
  private order(sequence: string): void {
    const { output } = this.terminal;
    if (typeof output.fd !== "number" || !isatty(output.fd)) {
      output.write(sequence);
      return;
    }
    try {
      writeSync(output.fd, sequence);
    } catch {
      // The terminal is gone.
    }
  }

  /** Goes to the first row of what is drawn and empties the screen from there. */
  private toStart(): string {
    return this.drawn > 0 ? `\u001b[${this.drawn}A\r\u001b[J` : "";
  }

  /** One screen, until `answer` gives something. */
  private async screen<Answer>(
    rows: () => readonly string[],
    answer: (key: TerminalKey, isEarly: boolean) => Answer | undefined,
  ): Promise<Answer> {
    const shownAt = this.now();
    return await new Promise<Answer>((resolve) => {
      const draw = (): void => this.draw(rows());
      this.redraw = draw;
      this.onKeys = (keys) => {
        for (const key of keys) {
          const found = answer(key, this.now() - shownAt < SETTLES_MS);
          if (found === undefined) continue;
          // What stands behind the answer in the same read was typed for nothing that is on the screen.
          this.onKeys = undefined;
          this.redraw = undefined;
          this.clear();
          resolve(found);
          return;
        }
        draw();
      };
      draw();
    });
  }

  /**
   * For a line that shows what is typed: whether it has to stay unseen now. What came in one piece waits until the terminal is quiet, and
   * what may be a piece of a key waits for more.
   */
  private guard(): {
    readonly saw: (key: TerminalKey, text: string) => void;
    readonly hides: (text: string) => boolean;
  } {
    let isWaiting = false;
    let last = 0;
    let quiet: NodeJS.Timeout | undefined;
    return {
      hides: (text) => isWaiting || looksLikeTypedKey(text),
      saw: (key, text) => {
        if (key.kind !== "text") {
          if (text === "") isWaiting = false;
          return;
        }
        const isBurst = this.now() - last < BURST_MS; // a line can hand over a paste sign by sign
        last = this.now();
        if (!key.pasted && Array.from(key.text).length < 2 && !isBurst && !isWaiting) return;
        isWaiting = true;
        clearTimeout(quiet);
        quiet = setTimeout(() => {
          if (mayBePieceOfKey(text)) return;
          isWaiting = false;
          this.redraw?.();
        }, PASTE_REST_MS);
      },
    };
  }

  /** A list. With `filters` typing leaves only the lines that hold what was typed. `marked`: the line to begin on. */
  async pick<T>(
    title: string,
    lines: readonly ListLine<T>[],
    options: { readonly filters?: boolean; readonly marked?: number; readonly note?: string } = {},
  ): Promise<Picked<T>> {
    let marked = Math.max(0, options.marked ?? 0);
    let typed = "";
    const guard = this.guard();
    const found = (): readonly ListLine<T>[] => linesFor(lines, typed);
    const rows = (): readonly string[] => {
      const shown = found();
      const note = this.noteRows(options.note);
      const filter =
        options.filters === true
          ? [
              "",
              typed === ""
                ? "Type to search"
                : `Search: ${guard.hides(typed) ? dotsFor(typed) : typed}`,
            ]
          : [];
      const room = Math.max(3, (this.terminal.output.rows ?? 24) - 6 - note.length - filter.length);
      const { from, to } = shownRows(shown.length, marked, room);
      return [
        title,
        ...note,
        "",
        ...(shown.length === 0
          ? [`${UNMARKED}Nothing found`]
          : shown
              .slice(from, to)
              .map((line, index) => `${from + index === marked ? MARKED : UNMARKED}${line.words}`)),
        ...filter,
        "",
        LIST_HINT,
      ];
    };
    return await this.screen<Picked<T>>(rows, (key, isEarly) => {
      const shown = found();
      if (key.kind === "stop") return { kind: "stopped" };
      if (key.kind === "back") {
        if (typed === "") return { kind: "back" };
        typed = "";
        guard.saw(key, typed);
        marked = 0;
      } else if (key.kind === "up") marked = Math.max(0, marked - 1);
      else if (key.kind === "down") marked = Math.min(Math.max(0, shown.length - 1), marked + 1);
      else if (key.kind === "enter") {
        const line = shown[marked];
        if (line !== undefined && !isEarly) return { kind: "picked", value: line.value };
      } else if (options.filters === true) {
        if (key.kind === "erase") typed = Array.from(typed).slice(0, -1).join("");
        else if (key.kind === "clear") typed = "";
        else if (key.kind === "text") typed += withoutBreaks(key.text);
        guard.saw(key, typed);
        marked = 0;
      }
      return undefined;
    });
  }

  /**
   * One value. `hidden`: it is never written, only a dot for each sign; a function decides by what is typed. `from` stands in it already. `check` gives what is wrong with it, and then it can be mended.
   * The line end that is copied along with a key does not send it.
   */
  async fill(
    title: string,
    options: {
      readonly hidden?: boolean | ((text: string) => boolean);
      readonly note?: string;
      readonly check?: (text: string) => string | undefined;
      readonly from?: string;
    } = {},
  ): Promise<Filled> {
    const { hidden = false } = options;
    const hides = (value: string): boolean =>
      typeof hidden === "function" ? hidden(value) : hidden;
    let text = options.from ?? "";
    let wrong: string | undefined;
    const guard = this.guard();
    const rows = (): readonly string[] => {
      const room = this.columns - MARKED.length - 2;
      const signs = Array.from(text);
      const value = hides(text) || guard.hides(text) ? dotsFor(text) : signs.slice(-room).join("");
      return [
        title,
        ...this.noteRows(options.note),
        "",
        `${MARKED}${value}▏`,
        "",
        ...(wrong === undefined ? [] : [wrong]),
        FIELD_HINT,
      ];
    };
    return await this.screen<Filled>(rows, (key, isEarly) => {
      if (key.kind === "stop") return { kind: "stopped" };
      if (key.kind === "back") return { kind: "back" };
      if (key.kind === "enter") {
        if (isEarly) return undefined;
        wrong = options.check?.(text.trim());
        return wrong === undefined ? { kind: "filled", text: text.trim() } : undefined;
      }
      if (key.kind === "text") text += withoutBreaks(key.text);
      else if (key.kind === "erase") text = Array.from(text).slice(0, -1).join("");
      else if (key.kind === "clear") text = "";
      guard.saw(key, text);
      wrong = undefined;
      return undefined;
    });
  }
}
