/**
 * W4-03 — Mouse slice (pure). Terminal mouse reporting is opt-in and must be turned OFF the moment
 * the overlay that uses it closes: while it is on, the terminal captures the pointer and the user
 * loses normal drag-to-select-and-copy at the prompt. So this module owns two things and nothing
 * else — no Ink, no I/O, no timers:
 *
 *   1. the enable/disable escape strings (SGR extended mode: button events `1000` + SGR-coordinate
 *      reporting `1006`, which reports column/row as decimals and so never collides with the
 *      composer's own byte-range keys the way legacy X10 coordinates could);
 *   2. a pure parser from a raw mouse escape sequence to a small typed event
 *      (`wheel-up | wheel-down | click`), tolerant of the leading ESC being stripped — Ink hands the
 *      sequence to a `useInput` handler with its first `\x1b` removed.
 *
 * The App shell writes the strings (gated on an overlay being open); the overlay/panel components
 * route the parsed events to their own scroll/selection state.
 */

/** Turn ON SGR mouse reporting: button press/release + wheel, extended (SGR `1006`) coordinates. */
export const MOUSE_ENABLE = "\x1b[?1000h\x1b[?1006h";

/**
 * Turn it OFF again — the exact inverse, in LIFO order. This MUST run on every overlay close and on
 * unmount, or the prompt is left with the pointer captured (no text selection). Kept as a constant so
 * the enable/disable pair is obviously symmetric at the call site.
 */
export const MOUSE_DISABLE = "\x1b[?1006l\x1b[?1000l";

/**
 * The full-screen chat also wants the moves of a held button (`1002`), for marking text, and those without one (`1003`), so that a row that
 * opens lights up under the pointer. A terminal that does not know the last one stays with the one before. Lists and pages want neither.
 */
export const MARKING_ENABLE = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h";
export const MARKING_DISABLE = "\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l";

export type MouseButton = "left" | "middle" | "right";

export type MouseEvent =
  | { readonly kind: "wheel-up" }
  | { readonly kind: "wheel-down" }
  | {
      readonly kind: "click";
      readonly button: MouseButton;
      /** 1-based terminal column, exactly as the terminal reported it. */
      readonly col: number;
      /** 1-based terminal row, exactly as the terminal reported it. */
      readonly row: number;
    };

/**
 * An SGR mouse report is `ESC [ < btn ; col ; row (M|m)` where `M` is a press and `m` a release. The
 * leading ESC is optional here because Ink strips one `\x1b` before it reaches `useInput`, so we
 * accept both the raw sequence and the stripped `[<…` form.
 */
const SGR_MOUSE_RE = /^\x1b?\[<(\d+);(\d+);(\d+)([Mm])$/;

const WHEEL_BIT = 0x40; // button-code bit 6 set → this is a wheel event, not a button
const MOTION_BIT = 0x20; // bit 5 set → a move while a button is held
const BUTTON_MASK = 0x03; // low two bits → which button / wheel direction

/**
 * Parse one raw mouse escape sequence into a typed event, or `undefined` when it is not a mouse
 * report (any other key). Wheel direction and click button come out of the button-code bitfield:
 * bit 6 marks a wheel (low bit 0 = up, 1 = down; tilt wheels 66/67 are ignored); otherwise the low
 * two bits pick the button. Only a button PRESS is a click — releases and drag-motion never select.
 */
export function parseMouseEvent(seq: string | undefined): MouseEvent | undefined {
  if (seq === undefined) {
    return undefined;
  }
  const m = SGR_MOUSE_RE.exec(seq);
  if (m === null) {
    return undefined;
  }
  const btn = Number.parseInt(m[1]!, 10);
  const col = Number.parseInt(m[2]!, 10);
  const row = Number.parseInt(m[3]!, 10);
  const isPress = m[4] === "M";

  if ((btn & WHEEL_BIT) !== 0) {
    const dir = btn & BUTTON_MASK;
    if (dir === 0) {
      return { kind: "wheel-up" };
    }
    if (dir === 1) {
      return { kind: "wheel-down" };
    }
    return undefined; // horizontal tilt (66/67) — nothing sensible to do with it here
  }

  // A click is the PRESS of a real button. A release (`m`) is the tail of the same click, and a
  // drag-motion report is not a discrete selection — both are dropped so a single click fires once.
  if (!isPress || (btn & MOTION_BIT) !== 0) {
    return undefined;
  }
  const b = btn & BUTTON_MASK;
  const button: MouseButton = b === 0 ? "left" : b === 1 ? "middle" : "right";
  return { kind: "click", button, col, row };
}

/**
 * How many transcript lines one wheel notch scrolls in the pager — a comfortable step that reads as
 * "a few lines" without lurching a full page. Lists move one row per notch (arrow-key parity), so
 * they don't need a constant.
 */
export const WHEEL_LINE_STEP = 3;

/** The begin of a report whose end is still to come. */
const BEGUN_REPORT = /^\x1b\[(?:<[\d;]{0,14})?$/;
/** So much is also a key somebody pressed (Alt+[): it waits only where the mouse has just reported. */
const BEGINS_ANYTHING = "\x1b[";
const MOUSE_IS_AT_WORK_MS = 5_000;
/** A whole one, also where its first signs went ahead alone. Nobody types that in one read. */
const WHOLE_REPORT = /^(?:\x1b\[|\[)?(<\d{1,3};\d{1,5};\d{1,5}[Mm])/;
/** The end of a report comes right behind its begin (ms). */
const REPORT_IS_LOST_MS = 1_000;

/** Puts a report together that came in two reads: a wheel turned fast fills a read to its end. No piece of it is text for anybody. */
export class ReportPieces {
  /** What waits, read by read, so that it can be given on as it came. */
  private begun: { readonly reads: readonly string[]; readonly at: number } | undefined;
  private lastReportAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** What was really sent: the read itself, a report and what came behind it, or nothing yet. */
  take(read: string): readonly string[] {
    const at = this.now();
    // Esc was pressed while the wheel runs, and both came in one read: Ink gives them as one key that nobody knows.
    if (read.startsWith("\x1b\x1b[<") || (read === "\x1b\x1b[" && at - this.lastReportAt < MOUSE_IS_AT_WORK_MS)) return ["\x1b", ...this.take(read.slice(1))];
    const waiting = this.begun?.reads ?? [];
    const isInTime = this.begun !== undefined && at - this.begun.at < REPORT_IS_LOST_MS;
    this.begun = undefined;
    const reads = isInTime ? [...waiting, read] : [read];
    const text = reads.join("");
    // Waiting reads that turn out to be no report: typed ones go on, the torso of a report does not.
    const typed = waiting[0] === BEGINS_ANYTHING ? waiting : [];
    const isMouseAtWork = at - this.lastReportAt < MOUSE_IS_AT_WORK_MS;
    if (BEGUN_REPORT.test(text) && (text !== BEGINS_ANYTHING || isMouseAtWork)) {
      this.begun = { reads, at };
      return isInTime ? [] : typed;
    }
    const whole = WHOLE_REPORT.exec(text);
    if (whole === null) return [...typed, read];
    this.lastReportAt = at;
    const behind = text.slice(whole[0].length);
    return [...(isInTime ? [] : typed), `\x1b[${whole[1]!}`, ...(behind === "" ? [] : [behind])];
  }
}

/** The column of a mouse report, counted from 1, whichever button or wheel it is of. */
export function mouseColumn(seq: string): number | undefined {
  const at = SGR_MOUSE_RE.exec(seq);
  return at === null ? undefined : Number(at[2]);
}

/** Where the pointer is while no button is held; undefined for every other report. Counted from 1. */
export function parseMouseMove(seq: string | undefined): { readonly col: number; readonly row: number } | undefined {
  const match = SGR_MOUSE_RE.exec(seq ?? "");
  if (match === null) return undefined;
  const code = Number(match[1]);
  const isMove = (code & WHEEL_BIT) === 0 && (code & MOTION_BIT) !== 0 && (code & BUTTON_MASK) === 3;
  return isMove ? { col: Number(match[2]), row: Number(match[3]) } : undefined;
}

/** A button that goes down, moves while held, or comes up. */
export interface MouseButtonEvent {
  readonly kind: "press" | "drag" | "release";
  readonly button: MouseButton;
  /** Counted from 1, as the terminal reports it. */
  readonly col: number;
  readonly row: number;
}

/** The same reports for marking text, which needs the whole way of a button. The wheel is none. */
export function parseMouseButton(seq: string | undefined): MouseButtonEvent | undefined {
  const match = SGR_MOUSE_RE.exec(seq ?? "");
  if (match === null) return undefined;
  const code = Number(match[1]);
  const which = code & BUTTON_MASK;
  if ((code & WHEEL_BIT) !== 0 || which === 3) return undefined;
  return {
    kind: match[4] === "m" ? "release" : (code & MOTION_BIT) !== 0 ? "drag" : "press",
    button: which === 0 ? "left" : which === 1 ? "middle" : "right",
    col: Number(match[2]),
    row: Number(match[3]),
  };
}
