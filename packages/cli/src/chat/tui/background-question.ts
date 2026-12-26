/**
 * The question an ordinary start asks the terminal for its background (OSC 11, then DA1), without waiting for the answer.
 * Before it stands how wide the terminal draws some signs (sign-widths.ts), which is counted with as soon as it is known.
 *
 * cli-fast-dispatch.ts asks before it loads the chat, which takes longer than a terminal needs, so the first picture has
 * the colours for this window. An answer that comes later changes the colours of the first screen; without one the chat
 * looks as it does on any terminal that says nothing. The answer counts for this start only and nothing is saved.
 *
 * The answer comes through the keyboard's stream, and it can come in pieces. Two readers follow each other there: this
 * module until {@link BackgroundQuestion.handOver}, then Ink. So nothing is thrown away at the hand-over: typed keys and
 * an answer that has only begun go back into the stream in their order, and {@link BackgroundQuestion.replies}, which the
 * input guard asks for every key event, puts the pieces together, whichever screen is up.
 */
import path from "node:path";
import { connectHomeDir } from "../../connect/store.js";
import { readJsonFileSync } from "../../json-file.js";
import {
  awaitsPlaces,
  expectWideSigns,
  heardPlace,
  startAsksWidths,
  WIDTH_QUERY,
  widthsAsked,
  withoutPlaces,
} from "./sign-widths.js";
import {
  DA1_QUERY,
  type MeasuredBackground,
  measuredBackground,
  nodeTerminalBackgroundIo,
  OSC11_QUERY,
  shouldQueryTerminalBackground,
  type TerminalBackgroundIo,
} from "./terminal-background.js";
import { createTerminalReplyFilter, type TerminalReplyFilter } from "./terminal-input.js";

/** So long after the question an answer is still expected, for a link that stands still for a while. */
const ANSWER_EXPECTED_MS = 60_000;
/** Terminals answer in order, so little can come after DA1; a multiplexer may have to ask the outer terminal first. */
const COLOUR_AFTER_DA1_MS = 5_000;

const ESC = "\x1b";
/** What a colour report may hold: `rgb:ffff/ffff/ffff`, `rgba:…`, `#ffffff`. */
const COLOUR = "[rgba0-9A-F:/#]{0,40}";
const WHOLE_REPLY = `${ESC}\\]11;${COLOUR}(?:\\x07|\\x9c|${ESC}\\\\)|${ESC}\\[\\?[0-9;]{0,40}c`;
/** A reply at the start of what came. */
const REPLY_FIRST = new RegExp(`^(?:${WHOLE_REPLY})`, "iu");
/** Every reply in what came. */
const REPLIES = new RegExp(WHOLE_REPLY, "giu");
/** The beginning of a reply, cut off anywhere behind its ESC. */
const REPLY_BEGUN = new RegExp(
  `^${ESC}(?:\\](?:1(?:1(?:;${COLOUR}${ESC}?)?)?)?|\\[(?:\\?[0-9;]{0,40})?)$`,
  "iu",
);
/** The same for a place of the cursor, while one is awaited. */
const PLACE_FIRST = /^\x1b\[\d{1,5};\d{1,5}R/u;
const PLACE_BEGUN = /^\x1b\[\d{1,5}(?:;\d{0,5})?$/u;

export interface BackgroundQuestion {
  /** What the terminal said, or `undefined` so far. */
  readonly answer: () => MeasuredBackground | undefined;
  /** Whether nothing has come yet and something still can: whoever reads the terminal next would get it as typed text. */
  readonly isOut: () => boolean;
  /** Calls `listener` when an answer comes after now. Returns the way to stop. */
  readonly onAnswer: (listener: () => void) => () => void;
  /** Ends the reading here. What was typed, and an answer that is not whole, is left for the next reader. */
  readonly handOver: () => void;
  /** {@link handOver}, and the terminal is as it was before: when everything is said, or no screen follows. */
  readonly giveUp: () => void;
  /** Takes the terminal's replies out of Ink's key events, in one piece or in many. */
  readonly replies: TerminalReplyFilter;
}

/** What a question needs beside the terminal itself. */
export interface BackgroundQuestionIo extends TerminalBackgroundIo {
  /** Puts the terminal back as it was before the question. */
  readonly leave?: () => void;
  /** Ctrl-C while nothing listens for keys yet: it ends the program, as it does without the question. */
  readonly interrupt?: () => void;
}

let asked: BackgroundQuestion | undefined;

/** The question of this start, or `undefined` when nobody asked. */
export function askedBackground(): BackgroundQuestion | undefined {
  return asked;
}

/**
 * Whether an ordinary start asks. Beside {@link shouldQueryTerminalBackground}: not when `OMEGA_TUI_BACKGROUND` says it,
 * not on the Linux console and in Emacs' own terminal, which can print the question as text, and not on Windows.
 */
export function ordinaryStartAsks(options: {
  readonly theme: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly isTTY: boolean;
  readonly platform?: NodeJS.Platform;
}): boolean {
  const { env } = options;
  if ((options.platform ?? process.platform) === "win32") return false;
  if (/^(?:linux|eterm.*)$/iu.test((env["TERM"] ?? "").trim())) return false;
  if (/^(?:light|dark)$/iu.test((env["OMEGA_TUI_BACKGROUND"] ?? "").trim())) return false;
  return shouldQueryTerminalBackground(options);
}

/**
 * Asks for a start that comes to the first screen of the full-screen chat (fast-boot-start.ts says so), in a terminal
 * that takes the questions. With `--demo` and `--plain` there are no colours to choose.
 */
export function askBeforeFirstScreen(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): BackgroundQuestion | undefined {
  const terminal = nodeTerminalBackgroundIo();
  const { isTTY } = terminal;
  const theme = savedTheme(env);
  const isPlain = args.includes("--demo") || args.includes("--plain");
  const colour = !isPlain && ordinaryStartAsks({ theme, env, isTTY });
  // Windows is asked by fast-boot.tsx, which waits for the answer: its console has it in three milliseconds.
  const widths =
    process.platform !== "win32" &&
    startAsksWidths({ env, isTTY, isPlain: isPlain || theme === "plain" });
  if (isTTY) expectWideSigns(env);
  if (!colour && !widths) return undefined;
  const wasRaw = process.stdin.isRaw === true;
  const leave = (): void => {
    if (!wasRaw) process.stdin.setRawMode(false);
  };
  const interrupt = (): void => void process.kill(process.pid, "SIGINT");
  return askBackground({ ...terminal, leave, interrupt }, Date.now, { colour, widths });
}

function savedTheme(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const saved = readJsonFileSync(path.join(connectHomeDir(env), "tui-preferences.json"));
    const theme: unknown =
      saved !== null && typeof saved === "object" && Object.hasOwn(saved, "theme")
        ? (saved as { readonly theme: unknown }).theme
        : undefined;
    return typeof theme === "string" ? theme : undefined;
  } catch {
    return undefined; // none saved, or a file the chat cannot read either
  }
}

/** Asks. The io reads the terminal from now on, until {@link BackgroundQuestion.handOver}. */
export function askBackground(
  io: BackgroundQuestionIo,
  now: () => number = Date.now,
  asks: { readonly colour: boolean; readonly widths: boolean } = { colour: true, widths: false },
): BackgroundQuestion {
  let measured: MeasuredBackground | undefined;
  let expectedUntil = now() + ANSWER_EXPECTED_MS;
  let isHeard = false;
  const listeners = new Set<() => void>();
  const replied = (reply: string): void => {
    if (heardPlace(reply)) return;
    isHeard = true;
    if (reply.startsWith(`${ESC}[`)) {
      expectedUntil = Math.min(
        expectedUntil,
        measured === undefined && asks.colour ? now() + COLOUR_AFTER_DA1_MS : now(),
      );
      return;
    }
    if (measured !== undefined) return;
    measured = measuredBackground(reply.replace("\x9c", "\x07")); // the 8-bit end says the same as BEL
    if (measured !== undefined) for (const listener of [...listeners]) listener();
  };

  let read = "";
  const release = io.subscribe((chunk) => {
    // The pieces are searched together; what is left of them waits for the hand-over.
    read = withoutPlaces(read + chunk).replace(REPLIES, (reply) => {
      replied(reply);
      return "";
    });
    if (read.includes("\x03") && io.interrupt !== undefined) {
      question.giveUp();
      io.interrupt();
    } else if ((measured !== undefined || !asks.colour) && now() >= expectedUntil) {
      question.giveUp(); // all is said: until the first screen, keys mean again what they always mean
    }
  });
  if (asks.widths) widthsAsked();
  try {
    io.write((asks.widths ? WIDTH_QUERY : "") + (asks.colour ? OSC11_QUERY : "") + DA1_QUERY);
  } catch {
    expectedUntil = now(); // nobody was asked
  }

  let reading = true;
  const question: BackgroundQuestion = {
    answer: () => measured,
    isOut: () => !isHeard && now() < expectedUntil,
    onAnswer: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    handOver: () => {
      if (!reading) return;
      reading = false;
      release();
      if (read.length > 0) io.giveBack?.(read);
      read = "";
    },
    giveUp: () => {
      if (!reading) return;
      question.handOver();
      io.leave?.();
    },
    replies: replyReader(replied, () => now() < expectedUntil, now),
  };
  asked = question;
  return question;
}

/**
 * Puts a reply together from Ink's key events, which are cut wherever a read ended: Ink gives out an unfinished sequence
 * as it is. Once no reply is expected any more, the events go to the filter every start has.
 */
function replyReader(
  replied: (reply: string) => void,
  expected: () => boolean,
  now: () => number,
): TerminalReplyFilter {
  const usual = createTerminalReplyFilter({ now });
  /** The beginning of a reply that has come so far, from its ESC on. */
  let begun = "";
  /** The event before this one was ESC alone. It was given on, because it is a key, and may be the first byte of a reply. */
  let escape = false;
  /** The first characters of what has begun reached the chat already (that ESC). */
  let givenOn = false;

  return {
    filter(event) {
      if (begun.length === 0 && !expected()) return usual.filter(event);
      const text = (begun.length > 0 ? begun : escape ? ESC : "") + event;
      if (begun.length === 0) givenOn = escape;
      escape = false;
      const reply = (REPLY_FIRST.exec(text) ?? (awaitsPlaces() ? PLACE_FIRST.exec(text) : null))?.[0];
      if (reply !== undefined) {
        begun = "";
        replied(reply);
        return text.length > reply.length ? text.slice(reply.length) : undefined;
      }
      if (REPLY_BEGUN.test(text) || (awaitsPlaces() && PLACE_BEGUN.test(text))) {
        begun = text;
        return undefined;
      }
      // No reply after all. What can be a key or typed text is given on, such as `[` after Esc or a digit after Alt+].
      const typed = event.startsWith(ESC) ? "" : typedIn(begun, givenOn);
      begun = "";
      if (event === ESC) {
        escape = true;
        return event;
      }
      return typed + event;
    },
  };
}

/** What of the beginning of a reply can be keys; the rest is what is left of a reply that broke off. */
function typedIn(begun: string, givenOn: boolean): string {
  if (givenOn && begun.startsWith(`${ESC}[`)) return begun.slice(1);
  if (/^\x1b\[[\d;]*$/u.test(begun)) return begun; // an arrow key cut in two
  return /^\x1b\](1{0,2})$/u.exec(begun)?.[1] ?? "";
}
