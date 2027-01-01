/**
 * How far the chat goes for the reports of a wheel or of two fingers. A terminal says only "up" or "down" for both, and slow fingers and a wheel
 * can send exactly the same. So nothing is guessed from the pace about which of them it was: how far a report goes hangs on the terminal and the
 * computer, and the person can set it. Only a hard flick goes further than its reports ({@link rowsForPace}). No React and no clock here but in
 * {@link WheelRows}.
 */

/** The rows for a report that stands for a whole notch. */
const ROWS_OF_A_NOTCH = 3;
/** The slowest and the quickest that a person can set. */
const SPEEDS = { least: 1, most: 10 } as const;

/** Every speed there is, the slowest first. */
export const SCROLL_SPEEDS: readonly number[] = Array.from(
  { length: SPEEDS.most - SPEEDS.least + 1 },
  (_, at) => SPEEDS.least + at,
);

export const rowsInWords = (rows: number): string => `${rows} row${rows === 1 ? "" : "s"}`;

/** `3 rows for a step of the wheel: you set it, for every terminal on this computer`. */
export const stepsInWords = (set: number | undefined, usual: number): string =>
  `${rowsInWords(set ?? usual)} for a step of the wheel: ${set === undefined ? "the usual for this terminal" : "you set it, for every terminal on this computer"}`;

/** What stands in the settings as the speed, or nothing when it is no such number. */
export function scrollSpeedIn(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= SPEEDS.least &&
    value <= SPEEDS.most
    ? value
    : undefined;
}

/**
 * What one report stands for. `notch`: a whole notch of a wheel, and fingers have to go as far for one. `either`: one report comes for a notch, and
 * one for each row that fingers move, and nothing tells them apart. `row`: the terminal sends some for a notch, or nobody knows. A terminal that
 * was started from another one still has the names which that one left, so the plainest sign goes first.
 */
export function reportIs(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): "notch" | "either" | "row" {
  const has = (name: string): boolean => (env[name] ?? "") !== "";
  if (platform === "win32" || has("WT_SESSION") || env.TERM_PROGRAM === "vscode") return "notch";
  // Which terminal stands in front of these, and whose mouse it is, cannot be seen from here.
  if (["SSH_CONNECTION", "SSH_TTY", "TMUX", "STY"].some(has) || env.LC_TERMINAL === "iTerm2")
    return "row";
  const term = env.TERM ?? "";
  // These two and xterm hear of a wheel only as clicks of a button, which X makes out of fingers as well.
  if (/^(?:rxvt|st)(?:-|$)/u.test(term)) return "notch";
  if (/^(?:xterm-kitty|foot|wezterm)/u.test(term)) return "either";
  if (!/^(?:xterm|konsole|vte|gnome)(?:-(?:\d+color|direct))?$/u.test(term)) return "row";
  if (has("TERM_PROGRAM")) return env.TERM_PROGRAM === "WezTerm" ? "either" : "row";
  if (has("VTE_VERSION")) return "either";
  return has("KONSOLE_VERSION") || has("XTERM_VERSION") ? "notch" : "row";
}

/**
 * The rows for one report where the person has set nothing.
 * Uses a snappy 3-row baseline across modern terminals (matching OpenCode / Claude Code / Codex feel)
 * so both mouse wheels and macOS trackpads scroll crisply without sluggish 1-line crawling, while
 * `/scroll-speed 1..10` still lets anyone choose an exact fixed step.
 */
export function usualRows(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  onlyWheels: () => boolean,
): number {
  // Keep environment classification live for callers/diagnostics; default baseline is snappy 3 rows.
  void reportIs(env, platform);
  void onlyWheels;
  return ROWS_OF_A_NOTCH;
}

/** Reports that come within one picture are one movement (ms). */
const PICTURE_MS = 16;

/**
 * Velocity multiplier for rapid wheel/trackpad flicks (reports/sec -> multiplier on baseline step).
 * Gentle reading (<= 90 reports/sec) stays at 1x (snappy 3-row baseline); rapid flicks ramp smoothly
 * (+1x per +80 reports/sec) up to 4x (up to 12 lines/report, clamped to half the viewport per 16ms frame).
 */
const FLICK = { from: 90, full: 330, most: 4 } as const;
/** The pace is that of at least so long: a few reports that come together are no flick, and a flick gets quicker over some pictures (ms). */
const PACE_OVER_MS = 160;

/** The rows for one report of one row at this pace. It grows evenly, so nothing jumps when a flick begins or runs out. */
export function rowsForPace(reportsInASecond: number): number {
  const part = (reportsInASecond - FLICK.from) / (FLICK.full - FLICK.from);
  return 1 + (FLICK.most - 1) * Math.min(1, Math.max(0, part));
}

/** Fingers that rest this long have ended their swipe, also the part of it that runs on without them (ms). */
const SWIPE_ENDS_MS = 500;
/** No key holds a swipe for longer than this: one that comes so evenly for so long is made by fingers (ms). */
const HOLD_ENDS_MS = 2000;
/** A swipe that runs on only gets slower. So many reports behind a rest, each so much quicker than the rest was long: the fingers have begun anew. */
const NEW_SWIPE = { reports: 3, quicker: 2 } as const;
/** A shorter wait is no rest of the fingers: also a swipe that runs evenly has such waits (ms). */
const REST_MS = 50;
/** Reports this close were read together (ms). */
const ONE_READ_MS = 4;
/** The pace of a swipe is that of so many of its newest reads. */
const READS_OF_A_PACE = 4;
/** A rest leaves so many times fewer reports than the pace before it lets expect. */
const FEWER = 3;
/** A terminal does not hold reports back for longer than this (ms). */
const HELD_BACK_MS = 200;
/** So many reports the other way in a row turn the swipe round. A single one can be a finger that trembles. */
const TURNS_ROUND = 2;
/** So often it is looked at whether Omega itself stood still (ms). */
const LOOK_MS = 10;
/** A report can still wait to be read behind so many of the newest stops, not behind older ones. */
const STOPS_THAT_COUNT = 2;

/** Reports that were read together, and the wait before them. */
type Read = { readonly at: number; readonly wait: number; reports: number };

const NOTHING_BEHIND = { at: 0, from: 0, reports: 0, rows: 0 } as const;

/** One swipe, from its first report until the fingers rest. Knows what of it still moves the chat when a key has set the place. */
class Swipe {
  private last: number;
  private reads: Read[] = [];
  private turned = 0;
  private keyAt: number | undefined;
  /** The longest rest behind the key, and what came behind it. */
  private rest = 0;
  private restBefore = 0;
  private behind: { -readonly [K in keyof typeof NOTHING_BEHIND]: number } = { ...NOTHING_BEHIND };
  private lookedAt: number;
  private stops: number[] = [];
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly isUp: boolean,
    private readonly now: () => number,
  ) {
    this.last = this.lookedAt = now();
    this.timer = setInterval(() => this.look(), LOOK_MS);
    this.timer.unref();
  }

  end(): void {
    clearInterval(this.timer);
  }

  /** A key has set the place. */
  settle(): void {
    [this.keyAt, this.rest, this.turned] = [this.now(), 0, 0];
    this.behind = { ...NOTHING_BEHIND };
  }

  /** Whether this report, up or down, belongs to another swipe. It counts those the other way. */
  endsBefore(isUp: boolean): boolean {
    this.turned = isUp === this.isUp ? 0 : this.turned + 1;
    return this.turned >= (this.keyAt === undefined ? 1 : TURNS_ROUND) || this.hasEnded();
  }

  /** The rows that this report moves the chat: none while the key holds. */
  rowsOf(rows: number): number {
    if (this.turned > 0) return rows;
    const heard = this.heardUntil();
    if (this.keyAt !== undefined && heard - this.keyAt >= HOLD_ENDS_MS) this.keyAt = undefined;
    this.take(heard);
    if (this.keyAt === undefined) return rows;
    this.behind.reports += 1;
    this.behind.rows += rows;
    if (!this.isNew()) return 0;
    this.keyAt = undefined;
    return this.behind.rows;
  }

  /** The reports in a second, by the newest reads. While Omega stood still they only waited, and that time counts with them. */
  pace(): number {
    // A burst dumped right after an event-loop stall is NOT a trackpad flick.
    if (this.reads.some((read) => read.wait >= HELD_BACK_MS)) return 0;
    const [ms, reports] = this.reads.reduce(([m, r], read) => [m + read.wait, r + read.reports], [0, 0]);
    return (reports * 1000) / Math.max(PACE_OVER_MS, ms);
  }

  private take(heard: number): void {
    const at = this.now();
    const [newest] = this.reads;
    if (newest !== undefined && at - newest.at <= ONE_READ_MS) newest.reports += 1;
    else {
      this.reads = [{ at, wait: at - this.last, reports: 1 }, ...this.reads].slice(
        0,
        READS_OF_A_PACE + 1,
      );
      const quiet = Math.max(0, heard - this.last);
      if (quiet >= this.rest) {
        [this.restBefore, this.rest] = [this.rest, quiet];
        this.behind = { at, from: this.last + quiet, reports: 0, rows: 0 };
      }
    }
    this.last = at;
    if (this.behind.at === this.reads[0]?.at && !this.cameTooFew()) this.rest = this.restBefore;
  }

  /** Fewer than the pace before lets expect. Many at once: the terminal only held them back, and the fingers did not rest. */
  private cameTooFew(): boolean {
    const [newest, ...before] = this.reads;
    if (newest === undefined || newest.reports === 1 || newest.wait >= HELD_BACK_MS) return true;
    const [ms, reports] = before.reduce(
      ([m, r], read) => [m + read.wait, r + read.reports],
      [0, 0],
    );
    return newest.wait * reports >= FEWER * ms * newest.reports;
  }

  /** Whether what came behind the longest rest is no run-out any more. */
  private isNew(): boolean {
    const { at, from, reports } = this.behind;
    const isEnough = reports >= NEW_SWIPE.reports && this.last - at > ONE_READ_MS;
    const each = (this.last - from) / (reports - 1);
    return isEnough && this.rest >= REST_MS && each * NEW_SWIPE.quicker < this.rest;
  }

  private look(): void {
    this.stops = [this.stop(), ...this.stops].slice(0, STOPS_THAT_COUNT - 1);
    this.lookedAt = this.now();
    if (this.hasEnded()) this.end();
  }

  private hasEnded(): boolean {
    return this.heardUntil() - this.last >= SWIPE_ENDS_MS;
  }

  /** What the terminal sent until then has been read. */
  private heardUntil(): number {
    return this.now() - this.stops.reduce((all, stop) => all + stop, this.stop());
  }

  /** For so long Omega stood still since the last look. */
  private stop(): number {
    return Math.max(0, this.now() - this.lookedAt - LOOK_MS);
  }
}

/** Adds up the rows for one picture, up and down together. The first ones go at once, and nothing is kept for later than the next picture. */
export class WheelRows {
  private gathered = 0;
  private givenAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private swipe: Swipe | undefined;

  constructor(
    /** Positive toward older messages. */
    private readonly scroll: (rows: number) => void,
    /** The rows of the window: more than half of them in one picture, and nobody sees where the text went. */
    private readonly windowRows: () => number,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** Positive toward older messages. `isUsual`: nobody has set how far a report goes, so a hard flick may go further. Else it goes just so far. */
  add(rows: number, isUsual = false): void {
    if (this.swipe?.endsBefore(rows > 0) !== false) {
      this.swipe?.end();
      this.swipe = new Swipe(rows > 0, this.now);
      this.gathered = Math.trunc(this.gathered); // a part of a row belongs to the swipe that ended
    }
    const moved = this.swipe.rowsOf(rows);
    if (moved === 0) return;
    this.gathered += isUsual && (Math.abs(moved) === 1 || Math.abs(moved) === ROWS_OF_A_NOTCH)
      ? moved * rowsForPace(this.swipe.pace())
      : moved;
    const wait = this.givenAt + PICTURE_MS - this.now();
    if (wait <= 0) this.give();
    else this.timer ??= setTimeout(() => this.give(), Math.ceil(wait));
  }

  /** What is gathered goes now: a button is pressed on what stands there. */
  give(): void {
    const most = Math.max(1, Math.floor(this.windowRows() / 2));
    const whole = Math.trunc(this.gathered);
    const part = this.gathered - whole;
    const rows = Math.min(most, Math.max(-most, whole));
    this.forget();
    this.gathered = part; // less than a row, for the next report of this swipe
    if (rows === 0) return;
    this.givenAt = this.now();
    this.scroll(rows);
  }

  /** A key has set the place: what the swipe before it still sends moves nothing any more. */
  settle(): void {
    this.forget();
    this.swipe?.settle();
  }

  /** Nothing of what is gathered is wanted any more. */
  forget(): void {
    clearTimeout(this.timer);
    [this.timer, this.gathered] = [undefined, 0];
  }
}
