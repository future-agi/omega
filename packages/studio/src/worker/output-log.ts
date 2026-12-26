// What the project's code prints, kept for the page: one concern. `omega dev` hands every piece the worker writes to its
// two pipes to the terminal, as always, and then to this log. The log makes lines of the pieces, takes out what must
// not be shown, and keeps the newest lines in memory only: nothing is written to disk, and nothing is left when Studio
// stops.
//
// IT NEVER MAKES A RUN WAIT. A pipe that is read slowly stops the program that prints. So a piece is only put in a queue
// here, with its time and the runs of that moment. The work is done afterwards, a few milliseconds at a time with pauses
// between, and when more waits than fits, the oldest pieces are dropped unread and their lines counted.
//
// MASKING comes before keeping. First the values Studio knows (the project's env, the session's keys), over the stream,
// so a value split over two pieces, or one of several lines, is found (StudioStreamRedactor). Then, per line without its
// colour codes, the known values once more (a colour code inside a value would have hidden it) and text shaped like a
// credential. A line is cut only after that, so no cut leaves a part of a value. A private key has many lines: from its
// first mark to its last nothing is shown.
//
// After dropped pieces the next one may begin inside a value whose start is gone: what can be the end of a known value
// is taken out first, and the broken line is not shown (`mend`), nor are lines that can be the rest of a private key.
//
// WHICH RUN printed a line, two pipes cannot say. `runs` names the runs the worker was executing when the line came: a
// time, not an origin.
//
// Every line gets the next id, a dropped one too, so a gap between two ids is the number of lines a reader did not get.

import { StringDecoder } from "node:string_decoder";
import {
  STUDIO_OUTPUT_LIMITS,
  type StudioOutputDroppedEvent,
  type StudioOutputEvent,
} from "@omega/studio-protocol";
import {
  redactUnknownCredentials,
  StudioStreamRedactor,
  type StudioSecretSet,
} from "../http/redaction.js";
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";
import { textStart } from "../whole-text.js";

export type StudioOutputStream = StudioOutputEvent["stream"];

/** What a worker start hands its output to. `end` is called once, after the last piece. */
export interface StudioOutputTap {
  write(stream: StudioOutputStream, piece: Buffer): void;
  end(): void;
}

export interface StudioOutputRecord {
  readonly id: number;
  readonly event: StudioOutputEvent | StudioOutputDroppedEvent;
}

/** What a route needs of the log. */
export interface StudioOutputReader {
  /**
   * What is kept after `after` (0: everything), and from then on every new line in the groups they arrive in: one step, so
   * no line falls between the two. An id the log never gave (Studio was started again) starts over.
   */
  follow(
    after: number,
    listener: (records: readonly StudioOutputRecord[]) => void,
  ): { readonly records: readonly StudioOutputRecord[]; readonly stop: () => void };
}

export interface StudioOutputLogOptions {
  readonly secrets: StudioSecretSet;
  /** The runs executing now, oldest first. */
  readonly runs: () => readonly string[];
  readonly now?: () => Date;
}

/** Read past the cut, so a credential that crosses it is still seen whole. */
const CUT_MARGIN = 4_096;
/** A held piece that may be the start of a known value: past this, the rest of that pipe is not shown at all. */
const MAX_HELD_BYTES = 256 * 1024;
/** Text without a line break is shown as a line after this long. */
const QUIET_MS = 1_000;
/** A reader is told this often at most, and then gets this many of the newest lines: nobody reads more, and a page has to draw them. */
const TELL_MS = 100,
  LINES_AT_ONCE = 500;
/** Pieces that wait to be read: enough for the lines that are kept. They are nowhere else, and nobody can read them here. */
const MAX_WAITING_BYTES = 256 * 1024;
/**
 * How long the log works in one go, and how long it lets others work when more is waiting. While pieces are dropped the
 * pause is longer: most of what it would read then is gone a moment later.
 */
const SLICE_MS = 5,
  PAUSE_MS = 20,
  FLOOD_PAUSE_MS = 100;

const TERMINAL_CODES =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;
/** Control characters except the tab, and the marks that turn the reading direction. */
const UNSEEN = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

const KEY_BEGINS = /-----BEGIN (?:[A-Z ]{1,40} )?PRIVATE KEY-----/;
const KEY_ENDS = /-----END (?:[A-Z ]{1,40} )?PRIVATE KEY-----/;
/** Longer than any key: text that only names the first mark does not hide a program's output for good. */
const MAX_KEY_LINES = 400;
/** A line of a key's body; right after dropped pieces only a longer one counts, for a short one is mostly a word. */
const KEY_BODY = /^\s*[A-Za-z0-9+/=]+\s*$/,
  KEY_BODY_START = /^\s*[A-Za-z0-9+/=]{16,}\s*$/;

interface Pipe {
  readonly stream: StudioOutputStream;
  readonly generation: number;
  decoder: StringDecoder;
  redactor: StudioStreamRedactor;
  /** The line so far, already without known values. */
  partial: string;
  /** After dropped pieces: what came since, until the rest of a known value can be told from other text (`mend`). */
  broken: string | undefined;
  /** The rest of a line whose start was dropped is not shown. */
  skipping: boolean;
  /** The lines of a private key so far; 0 outside one. */
  keyLines: number;
  /** After dropped pieces: `maybe` until the first whole line, `yes` while the lines look like the rest of a private key. */
  restOfKey: "no" | "maybe" | "yes";
  quiet: ReturnType<typeof setTimeout> | undefined;
}

interface Piece {
  readonly pipe: Pipe;
  /** Undefined: the worker has ended. */
  readonly bytes: Buffer | undefined;
  readonly at: Date;
  readonly runs: readonly string[];
}

interface Reader {
  /** The last id this reader has, as a line or in a count. */
  told: number;
  readonly listener: (records: readonly StudioOutputRecord[]) => void;
}

export class StudioOutputLog implements StudioOutputReader {
  private readonly kept: Array<{
    readonly id: number;
    readonly event: StudioOutputEvent;
    readonly bytes: number;
  }> = [];
  private bytes = 0;
  private lastId = 0;
  private lastTold = Number.NEGATIVE_INFINITY;
  private later: ReturnType<typeof setTimeout> | undefined;
  private readonly waiting: Piece[] = [];
  private waitingBytes = 0;
  private working = false;
  /** Pieces were dropped since the last slice. */
  private flooded = false;
  private readonly readers = new Set<Reader>();
  private readonly now: () => Date;

  constructor(private readonly options: StudioOutputLogOptions) {
    this.now = options.now ?? (() => new Date());
  }

  /** The two pipes of one worker. */
  tap(generation: number): StudioOutputTap {
    const pipes = new Map<StudioOutputStream, Pipe>();
    const pipeOf = (stream: StudioOutputStream): Pipe => {
      const pipe = pipes.get(stream) ?? {
        stream,
        generation,
        ...this.unread(),
        partial: "",
        broken: undefined,
        skipping: false,
        keyLines: 0,
        restOfKey: "no",
        quiet: undefined,
      };
      pipes.set(stream, pipe);
      return pipe;
    };
    return {
      write: (stream, bytes) => {
        this.queue({
          pipe: pipeOf(stream),
          bytes,
          at: this.now(),
          runs: this.options.runs().slice(0, STUDIO_OUTPUT_LIMITS.runs),
        });
      },
      end: () => {
        for (const pipe of pipes.values())
          this.queue({ pipe, bytes: undefined, at: this.now(), runs: [] });
      },
    };
  }

  private unread(): Pick<Pipe, "decoder" | "redactor"> {
    return {
      decoder: new StringDecoder("utf8"),
      redactor: new StudioStreamRedactor(this.options.secrets, MAX_HELD_BYTES),
    };
  }

  private queue(piece: Piece): void {
    this.waiting.push(piece);
    this.waitingBytes += piece.bytes?.length ?? 0;
    while (this.waitingBytes > MAX_WAITING_BYTES && this.waiting.length > 1) {
      this.flooded = true;
      this.drop(this.next());
    }
    if (this.working) return;
    this.working = true;
    setImmediate(() => this.work()).unref();
  }

  private next(): Piece {
    const piece = this.waiting.shift()!;
    this.waitingBytes -= piece.bytes?.length ?? 0;
    return piece;
  }

  private work(): void {
    const began = performance.now();
    while (this.waiting.length > 0 && performance.now() - began < SLICE_MS) this.read(this.next());
    this.tell();
    if (this.waiting.length === 0) this.working = false;
    else setTimeout(() => this.work(), this.flooded ? FLOOD_PAUSE_MS : PAUSE_MS).unref();
    this.flooded = false;
  }

  /** The oldest piece goes unread: its lines are counted, and the line it breaks off is not shown. */
  private drop(piece: Piece): void {
    const { pipe, bytes } = piece;
    if (bytes === undefined) {
      this.read(piece);
      return;
    }
    for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) this.lastId += 1;
    clearTimeout(pipe.quiet);
    Object.assign(pipe, this.unread(), {
      partial: "",
      broken: "",
      skipping: true,
      keyLines: 0,
      restOfKey: "maybe",
      quiet: undefined,
    });
  }

  private read({ pipe, bytes, at, runs }: Piece): void {
    const text = bytes === undefined ? pipe.decoder.end() : pipe.decoder.write(bytes),
      whole = pipe.broken === undefined ? text : this.mend(pipe, text, bytes === undefined);
    if (whole === undefined) return;
    this.take(
      pipe,
      pipe.redactor.push(whole) + (bytes === undefined ? pipe.redactor.flush() : ""),
      at,
      runs,
    );
    if (bytes === undefined) this.lineEnds(pipe, runs);
  }

  /**
   * The first text after dropped pieces, without the rest of a known value whose start is gone. While all of it occurs in a
   * known value, that value may go on in the next piece: undefined. Once it does not, the rest ends inside it.
   */
  private mend(pipe: Pipe, text: string, last: boolean): string | undefined {
    // A character cut in two at the gap reads as U+FFFD.
    const after = regExpReplace(pipe.broken! + text, /^\ufffd+/u, ""),
      forms = this.options.secrets.forms();
    pipe.broken = after;
    if (after === "" || forms.some((form) => form.includes(after))) return last ? "" : undefined;
    pipe.broken = undefined;
    const rest = (form: string): number => {
      for (let from = 1; from < form.length; from += 1)
        if (after.startsWith(form.slice(from))) return form.length - from;
      return 0;
    };
    return after.slice(forms.reduce((longest, form) => Math.max(longest, rest(form)), 0));
  }

  follow(
    after: number,
    listener: (records: readonly StudioOutputRecord[]) => void,
  ): { readonly records: readonly StudioOutputRecord[]; readonly stop: () => void } {
    const from = after > this.lastId ? 0 : after,
      reader: Reader = { told: this.lastId, listener };
    this.readers.add(reader);
    return {
      records: this.withGaps(from, this.lastId),
      stop: () => {
        this.readers.delete(reader);
      },
    };
  }

  private take(pipe: Pipe, given: string, at: Date, runs: readonly string[]): void {
    let text = given;
    if (pipe.skipping) {
      const ends = text.indexOf("\n");
      if (ends === -1) return;
      pipe.skipping = false;
      this.lastId += 1;
      text = text.slice(ends + 1);
    }
    if (text === "") return;
    clearTimeout(pipe.quiet);
    pipe.quiet = undefined;
    const lines = text.split("\n");
    lines.forEach((line, index) => {
      this.append(pipe, line);
      if (index < lines.length - 1) this.keep(pipe, at, runs);
    });
    if (pipe.partial === "") return;
    pipe.quiet = setTimeout(() => {
      this.lineEnds(pipe, runs);
      this.tell();
    }, QUIET_MS);
    pipe.quiet.unref();
  }

  /** Adds to the line. A carriage return starts it over, as in a terminal; past the cut nothing more is collected. */
  private append(pipe: Pipe, text: string): void {
    const whole = pipe.partial + text,
      ends = whole.endsWith("\r"),
      body = ends ? whole.slice(0, -1) : whole;
    // One at the end waits for what follows it: a line break makes the two one, anything else starts the line over.
    pipe.partial =
      textStart(
        body.slice(body.lastIndexOf("\r") + 1),
        STUDIO_OUTPUT_LIMITS.lineCharacters + CUT_MARGIN,
      ) + (ends ? "\r" : "");
  }

  private lineEnds(pipe: Pipe, runs: readonly string[]): void {
    clearTimeout(pipe.quiet);
    pipe.quiet = undefined;
    if (pipe.partial === "" || pipe.partial === "\r") return;
    this.keep(pipe, this.now(), runs);
  }

  private keep(pipe: Pipe, at: Date, runs: readonly string[]): void {
    const whole = pipe.partial.length < STUDIO_OUTPUT_LIMITS.lineCharacters + CUT_MARGIN,
      plain = regExpReplace(regExpReplace(pipe.partial, TERMINAL_CODES, ""), UNSEEN, "");
    pipe.partial = "";
    if (pipe.restOfKey !== "no") {
      const ends = regExpTest(KEY_ENDS, plain),
        body = regExpTest(pipe.restOfKey === "yes" ? KEY_BODY : KEY_BODY_START, plain);
      pipe.restOfKey = body ? "yes" : "no";
      if (ends || body) {
        this.lastId += 1;
        return;
      }
    }
    const line = this.withoutKey(pipe, plain, whole);
    if (line === undefined) return;
    this.lastId += 1;
    const masked = redactUnknownCredentials(this.options.secrets.redact(line));
    const text = textStart(masked, STUDIO_OUTPUT_LIMITS.lineCharacters);
    const event: StudioOutputEvent = {
      kind: "studio.output",
      at: at.toISOString(),
      stream: pipe.stream,
      text,
      ...(text.length < masked.length ? { cut: true as const } : {}),
      generation: pipe.generation,
      runs,
    };
    const bytes = Buffer.byteLength(text, "utf8");
    this.kept.push({ id: this.lastId, event, bytes });
    this.bytes += bytes;
    while (this.kept.length > STUDIO_OUTPUT_LIMITS.lines || this.bytes > STUDIO_OUTPUT_LIMITS.bytes)
      this.bytes -= this.kept.shift()!.bytes;
  }

  /** The line without a private key that begins in it and goes on; undefined inside one. A key that ends in its own line is left to the search. */
  private withoutKey(pipe: Pipe, line: string, whole: boolean): string | undefined {
    let text = line;
    if (pipe.keyLines > 0) {
      const ends = regExpExec(KEY_ENDS, text);
      pipe.keyLines = ends === null && pipe.keyLines < MAX_KEY_LINES ? pipe.keyLines + 1 : 0;
      if (pipe.keyLines > 0) return undefined;
      if (ends !== null) text = text.slice(ends.index + ends[0].length);
      if (text.trim() === "") return undefined;
    }
    const after = Math.max(0, text.lastIndexOf("-----END ")),
      begins = regExpExec(KEY_BEGINS, text.slice(after));
    if (begins === null) return text;
    if (whole) pipe.keyLines = 1;
    return `${text.slice(0, after + begins.index)}[redacted private key]`;
  }

  /** Gives each reader what it has not had: at once after a quiet moment, else a little later, with all that came meanwhile. */
  private tell(): void {
    if (this.later !== undefined || ![...this.readers].some(({ told }) => told < this.lastId))
      return;
    const wait = this.lastTold + TELL_MS - performance.now();
    if (wait > 0) {
      this.later = setTimeout(() => {
        this.later = undefined;
        this.tell();
      }, wait);
      this.later.unref();
      return;
    }
    this.lastTold = performance.now();
    for (const reader of [...this.readers]) {
      if (reader.told === this.lastId) continue;
      // Older lines than the newest few hundred are in the count.
      const records = this.withGaps(reader.told, this.lastId, LINES_AT_ONCE);
      reader.told = this.lastId;
      reader.listener(records);
    }
  }

  /** The kept lines with an id after `from` and up to `to`, the newest `most` of them, with one event for each run of ids that is missing. */
  private withGaps(
    from: number,
    to: number,
    most = Number.POSITIVE_INFINITY,
  ): StudioOutputRecord[] {
    const records: StudioOutputRecord[] = [];
    let last = from;
    const gap = (next: number, at: string) => {
      if (next - last > 1)
        records.push({
          id: next - 1,
          event: { kind: "studio.output.dropped", at, lines: next - last - 1 },
        });
    };
    const wanted = this.kept.filter(({ id }) => id > from && id <= to);
    for (const { id, event } of wanted.slice(Math.max(0, wanted.length - most))) {
      gap(id, event.at);
      records.push({ id, event });
      last = id;
    }
    gap(to + 1, this.now().toISOString());
    return records;
  }
}
