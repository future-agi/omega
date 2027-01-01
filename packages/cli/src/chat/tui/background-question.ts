/**
 * The question an ordinary start asks the terminal for its background (OSC 11, then DA1), without waiting for the answer.
 * Before it stands how wide the terminal draws some signs (sign-widths.ts), which is counted with as soon as it is known.
 *
 * cli-fast-dispatch.ts asks before it loads the chat, which takes longer than a terminal needs, so the first picture has
 * the colours for this window. An answer that comes later changes the colours of the first screen; without one the chat
 * looks as it does on any terminal that says nothing. The answer counts for this start only and nothing is saved.
 *
 * Also supports live focus-in OSC-11 re-probing ({@link BackgroundQuestion.reprobe} and
 * {@link reprobeAskedBackground}): re-opens the reply filter window briefly, emits OSC-11 + DA1
 * non-blockingly, consumes replies without leaking bytes into Ink/composer, and publishes changes
 * through {@link notifyBackgroundChange} / {@link onBackgroundChange}.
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
  FOCUS_IN_SEQUENCE,
  FOCUS_OUT_SEQUENCE,
  FOCUS_REPORTING_DISABLE,
  FOCUS_REPORTING_ENABLE,
  FOCUS_REPROBE_DEBOUNCE_MS,
  type MeasuredBackground,
  measuredBackground,
  nodeTerminalBackgroundIo,
  notifyBackgroundChange,
  onBackgroundChange,
  OSC11_QUERY,
  queryTerminalBackground,
  registerFocusReprobeTrigger,
  reprobeTerminalBackgroundOnFocus,
  shouldQueryTerminalBackground,
  type TerminalBackgroundIo,
} from "./terminal-background.js";
import { giveBack, isGround, isLeftBehind, setTo, TAKE_BACK_LEFT_BEHIND, toTry, triedOnScreen, tryGround, tryOnScreen } from "./own-ground.js";
import { answersCame, answersDue, forgetAnswers, hearOutTerminal } from "./late-answers.js";
import { createTerminalReplyFilter, type TerminalReplyFilter } from "./terminal-input.js";
import { TOKENS } from "./theme-tokens.js";

export {
  FOCUS_IN_SEQUENCE,
  FOCUS_OUT_SEQUENCE,
  FOCUS_REPORTING_DISABLE,
  FOCUS_REPORTING_ENABLE,
  FOCUS_REPROBE_DEBOUNCE_MS,
  onBackgroundChange,
  reprobeTerminalBackgroundOnFocus,
};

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
  /** Whether it has shown that it takes another background (own-ground.ts); undefined while that is still open. */
  readonly takesGround: () => boolean | undefined;
  /** Whether an answer can still come: whoever reads the terminal next would get it as typed text. */
  readonly isOut: () => boolean;
  /** Whoever leaves has waited long enough for it. */
  readonly forget: () => void;
  /** Calls `listener` when an answer comes after now that changes what is drawn or what gives the window back. Returns the way to stop. */
  readonly onAnswer: (listener: () => void) => () => void;
  /** Ends the reading here. What was typed, and an answer that is not whole, is left for the next reader. */
  readonly handOver: () => void;
  /**
   * {@link handOver}, and the terminal is as it was before: when everything is said, or no screen follows. What is still on its
   * way is heard out here, because nobody else would read it.
   */
  readonly giveUp: () => void;
  /** Takes the terminal's replies out of Ink's key events, in one piece or in many. */
  readonly replies: TerminalReplyFilter;
  /**
   * Non-blocking live OSC-11 + DA1 re-probe (e.g. on terminal focus-in `\x1b[I`). Arms the reply
   * filter window without grabbing stdin so replies never leak into the composer and hot-updates
   * `answer()`, `onAnswer`, and `onBackgroundChange` listeners when the terminal responds.
   */
  readonly reprobe?: () => boolean;
}

/** What a question needs beside the terminal itself. */
export interface BackgroundQuestionIo extends TerminalBackgroundIo {
  /** Puts the terminal back as it was before the question. */
  readonly leave?: () => void;
}

let asked: BackgroundQuestion | undefined;

/** The question of this start, or `undefined` when nobody asked. */
export function askedBackground(): BackgroundQuestion | undefined {
  return asked;
}

/**
 * Trigger a live non-blocking OSC-11 re-probe on the active {@link askedBackground} question, if one
 * exists. Returns `true` when the probe sequence was written cleanly.
 */
export function reprobeAskedBackground(): boolean {
  return asked?.reprobe?.() === true;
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
  // Whatever look is chosen: another one can be chosen later, and the usual one goes by the colour only when the window takes ours.
  return askBackground({ ...terminal, leave }, Date.now, { colour, widths, ground: colour });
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

/** The same trial for a start that waits for the answers of the terminal: its own background when it takes another one. */
export async function groundOffered(io: TerminalBackgroundIo, own: MeasuredBackground): Promise<string | undefined> {
  const ground = toTry(TOKENS.page[own.background], own.colour);
  const inOneBreath = await queryTerminalBackground(io, undefined, tryGround(ground, own.colour, OSC11_QUERY));
  if (inOneBreath === undefined || isGround(inOneBreath.colour, ground)) return inOneBreath && own.colour;
  // It said its own colour. Some terminals answer when all that was written is done, so it is taken back after the answer.
  const slowly = await queryTerminalBackground(io, undefined, setTo(ground) + OSC11_QUERY);
  io.write(giveBack(own.colour));
  return isGround(slowly?.colour, ground) ? own.colour : undefined;
}

/** Asks. The io reads the terminal from now on, until {@link BackgroundQuestion.handOver}. */
export function askBackground(
  io: BackgroundQuestionIo,
  now: () => number = Date.now,
  asks: { readonly colour: boolean; readonly widths: boolean; readonly ground?: boolean } = { colour: true, widths: false },
): BackgroundQuestion {
  let measured: MeasuredBackground | undefined;
  let expectedUntil = now() + ANSWER_EXPECTED_MS;
  /** Closing questions whose answer has not come. */
  let open = 1;
  /** The ground that was tried and is not answered yet. */
  let tried: string | undefined;
  let takesGround: boolean | undefined;
  /** The trial on the chat's screen has begun or waits for it (own-ground.ts): there is no third one. */
  let isLastTrial = false;
  let tookBack = false;
  /** True while an explicit live focus-in re-probe is awaiting an OSC-11 reply. */
  let reprobing = false;
  const isAskedAgain = (): void => {
    open += 1;
    answersDue();
    expectedUntil = now() + COLOUR_AFTER_DA1_MS;
  };
  const askAgain = (question: string): void => {
    isAskedAgain();
    try {
      io.write(question + DA1_QUERY);
    } catch {
      tried = undefined;
    }
  };
  const write = (order: string): void => {
    if (order === "") return;
    try {
      io.write(order);
    } catch {
      // the terminal is gone
    }
  };
  const heardAll = (): void => {
    for (const listener of [...listeners]) listener();
  };
  const listeners = new Set<() => void>();
  const replied = (reply: string): void => {
    if (heardPlace(reply)) return;
    if (reply.startsWith(`${ESC}[`)) {
      open = Math.max(0, open - 1);
      if (open <= 0 && reprobing) {
        reprobing = false;
      }
      if (open <= 0 && tried !== undefined) {
        tried = undefined; // it has said nothing about it
        takesGround = false;
        write(triedOnScreen(false));
        heardAll();
      }
      answersCame();
      expectedUntil = Math.min(
        expectedUntil,
        open > 0 || (measured === undefined && asks.colour) ? now() + COLOUR_AFTER_DA1_MS : now(),
      );
      return;
    }
    const said = measuredBackground(reply.replace("\x9c", "\x07")); // the 8-bit end says the same as BEL
    if (said === undefined) return;
    if (reprobing) {
      reprobing = false;
      const changed =
        measured === undefined ||
        measured.background !== said.background ||
        measured.colour !== said.colour;
      measured = said;
      notifyBackgroundChange(said);
      if (changed) heardAll();
      return;
    }
    if (measured !== undefined) {
      if (tried === undefined) return;
      const ground = tried;
      tried = undefined;
      const takesIt = isGround(said.colour, ground);
      if (!takesIt && !isLastTrial) {
        // It may take the ground and only be slow to say so: some answer when everything that was written is done.
        isLastTrial = true;
        write(tryOnScreen(ground, measured.colour, measured.background, () => {
          tried = ground;
          isAskedAgain();
          return OSC11_QUERY + DA1_QUERY;
        }));
        heardAll(); // it may have our colour now
        return;
      }
      takesGround = takesIt;
      write(triedOnScreen(takesIt));
      heardAll();
      return;
    }
    if (!tookBack && isLeftBehind(said.colour)) {
      tookBack = true; // of a chat that nobody could end: the terminal's own comes with the next answer
      askAgain(TAKE_BACK_LEFT_BEHIND + OSC11_QUERY);
      return;
    }
    measured = said;
    notifyBackgroundChange(said);
    if (asks.ground === true) {
      tried = toTry(TOKENS.page[said.background], said.colour);
      askAgain(tryGround(tried, said.colour, OSC11_QUERY));
    }
    heardAll();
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
  answersDue();
  try {
    io.write((asks.widths ? WIDTH_QUERY : "") + (asks.colour ? OSC11_QUERY : "") + DA1_QUERY);
  } catch {
    expectedUntil = now(); // nobody was asked
    forgetAnswers();
  }

  let reading = true;
  const reprobe = (): boolean => {
    if (!io.isTTY) return false;
    reprobing = true;
    open += 1;
    expectedUntil = now() + COLOUR_AFTER_DA1_MS;
    answersDue();
    try {
      io.write(OSC11_QUERY + DA1_QUERY);
      return true;
    } catch {
      reprobing = false;
      open = Math.max(0, open - 1);
      forgetAnswers();
      return false;
    }
  };

  const question: BackgroundQuestion = {
    forget: () => {
      open = 0;
      reprobing = false;
      forgetAnswers();
    },
    answer: () => measured,
    takesGround: () => takesGround,
    isOut: () => open > 0 && now() < expectedUntil,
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
      hearOutTerminal(read);
      question.handOver();
      io.leave?.();
    },
    replies: replyReader(replied, () => now() < expectedUntil, now),
    reprobe,
  };
  asked = question;
  registerFocusReprobeTrigger(reprobe);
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
      let text = (begun.length > 0 ? begun : escape ? ESC : "") + event;
      if (begun.length === 0) givenOn = escape;
      escape = false;
      let consumedAny = false;
      while (text.length > 0) {
        const reply = (REPLY_FIRST.exec(text) ?? (awaitsPlaces() ? PLACE_FIRST.exec(text) : null))?.[0];
        if (reply === undefined) break;
        consumedAny = true;
        begun = "";
        replied(reply);
        text = text.slice(reply.length);
      }
      if (consumedAny) {
        if (text.length === 0) return undefined;
        if (expected() && (REPLY_BEGUN.test(text) || (awaitsPlaces() && PLACE_BEGUN.test(text)))) {
          begun = text;
          return undefined;
        }
        return text;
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
