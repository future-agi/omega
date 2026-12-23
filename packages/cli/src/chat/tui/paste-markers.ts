/**
 * Does this terminal mark pastes? One answer for the whole chat, because it has one terminal.
 *
 * Lines typed quickly (`/help`, Enter, `my message`, Enter) and a paste from a terminal that does not
 * bracket it reach the process as the same bytes. An Enter among them can only be told from a pasted line
 * break when the terminal is known to put markers around a paste (DECSET 2004): then an unmarked line
 * break was typed. Only the terminal can say so. After switching the mode on, the chat asks for it (DECRQM), and
 * a terminal that knows the mode answers `ESC [ ? 2004 ; 1 $ y`. The answer comes in the same stream as the keys, so
 * everything read after it was sent with the mode on, and everything before it was maybe not. One question
 * takes one answer, for a short time, and nothing else counts. The terminal's name is asked for first, so its
 * answer has to come first: without a name, or with a later one, it stays unknown.
 *
 * Until then, and again after the mode was switched off (the editor, Ctrl-Z) or a paste lost its end
 * marker, the answer is "unknown", and a line break stays pasted text.
 *
 * A multiplexer (tmux, screen, Zellij) never counts: it can answer for itself while the terminal around it
 * pastes unmarked, and its own `paste-buffer` sends lines without markers. The environment names it, and where
 * that is lost (ssh, sudo, a changed TERM) tmux and screen name themselves when they are asked.
 */

import { regExpExec, regExpTest } from "../../own-fields.js";
import {
  TERMINAL_REPLY_WINDOW_MS,
  writeTtyControlSequence,
  type TtyControlStream,
} from "./terminal-input.js";

const ESC = "\x1b";
/** Two questions: which terminal is this (secondary device attributes), and is the paste mode on? */
const PASTE_MODE_QUESTION = `${ESC}[>c${ESC}[?2004$p`;
/** The name comes first, because it was asked first. */
const NAME_ANSWER = /^\x1b\[>(\d+)(?:;\d*)*c/;
const NAME_ANSWER_START = /^\x1b\[>(?:\d+(?:;\d*)*)?$/;
/** How tmux (`T`) and screen (`S`) name themselves. */
const MULTIPLEXER_NAMES: readonly string[] = ["84", "83"];
/** The answer: 1 = on, 3 = always on; 0, 2 and 4 = unknown mode, off, always off. */
const PASTE_MODE_ANSWER = /^\x1b\[\?2004;(\d+)\$y/;
/** What can be the start of the answer when a read ends inside it. No key sends any of these. */
const PASTE_MODE_ANSWER_START = /^\x1b\[\?(?:2(?:0(?:0(?:4(?:;(?:\d+\$?)?)?)?)?)?)?$/;
const PASTE_MODE_ON = `${ESC}[?2004h`;
const PASTE_MODE_OFF = `${ESC}[?2004l`;

type Env = Readonly<Record<string, string | undefined>>;

/** Runs inside a terminal multiplexer, whose own answer says nothing about the terminal around it. */
function insideMultiplexer(env: Env): boolean {
  return (
    [env["TMUX"], env["STY"], env["ZELLIJ"]].some(
      (value) => value !== undefined && value.length > 0,
    ) || /^(?:tmux|screen)/u.test(env["TERM"] ?? "")
  );
}

/**
 * Terminals that are not asked: macOS Terminal and the Linux console can print a letter of a question they
 * do not know, and a Windows console host answers for itself. For them it stays unknown.
 */
function skipsQuestion(env: Env, platform: NodeJS.Platform): boolean {
  return (
    platform === "win32" ||
    env["WT_SESSION"] !== undefined ||
    env["WSL_DISTRO_NAME"] !== undefined ||
    env["TERM_PROGRAM"] === "Apple_Terminal" ||
    /^(?:linux|dumb)?$/u.test(env["TERM"] ?? "")
  );
}

export interface PasteMarkers {
  /** What to write right after the paste mode was switched on; empty when this terminal is not asked. */
  request(): string;
  /** Unknown again: the mode was switched off, or a paste ended without its marker. */
  forget(): void;
  /**
   * Sees every input event before the key handlers. Returns the event, what is left of it after the
   * terminal's answer, or `undefined` when nothing is: the answer is never typed text, also when it is
   * late or split over two reads.
   */
  read(event: string): string | undefined;
  /** An unmarked line break read now was typed. */
  known(): boolean;
}

export function createPasteMarkers(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  now: () => number = Date.now,
): PasteMarkers {
  let counts = !insideMultiplexer(env);
  let known = false;
  let start = "";
  /** A question is open. */
  let answerDue = false;
  /** The terminal has said its name since then. */
  let named = false;
  /** While an answer can be on its way, `ESC [` alone is its start; later it is Option+[ again. */
  let answerDueUntil = 0;
  return {
    request() {
      if (!counts || skipsQuestion(env, platform)) return "";
      answerDue = true;
      named = false;
      answerDueUntil = now() + TERMINAL_REPLY_WINDOW_MS;
      return PASTE_MODE_QUESTION;
    },
    forget() {
      known = false;
      answerDue = false;
    },
    read(event) {
      const whole = start + event;
      start = "";
      const name = regExpExec(NAME_ANSWER, whole);
      if (name !== null) {
        named = answerDue;
        if (answerDue && MULTIPLEXER_NAMES.includes(name[1] ?? "")) {
          counts = false;
          known = false;
        }
        const rest = whole.slice(name[0].length);
        return rest.length > 0 ? this.read(rest) : undefined;
      }
      const answer = regExpExec(PASTE_MODE_ANSWER, whole);
      if (answer !== null) {
        if (answerDue && now() < answerDueUntil)
          known = counts && named && (answer[1] === "1" || answer[1] === "3");
        answerDue = false;
        answerDueUntil = 0;
        const rest = whole.slice(answer[0].length);
        return rest.length > 0 ? rest : undefined;
      }
      if (regExpTest(PASTE_MODE_ANSWER_START, whole) || regExpTest(NAME_ANSWER_START, whole)) {
        start = whole;
        return undefined;
      }
      if (whole === `${ESC}[`) {
        start = whole;
        return now() < answerDueUntil ? undefined : event;
      }
      if (event === ESC) start = ESC; // delivered as Esc; the rest of a split answer may still follow
      return event; // a start with no end is dropped: it was the terminal's, not the person's
    },
    known: () => known,
  };
}

/** The chat's terminal. */
export const pasteMarkers: PasteMarkers = createPasteMarkers();

/** Switch paste marking on, and ask the terminal whether it does it. */
export function switchPasteMarkersOn(output: TtyControlStream): void {
  writeTtyControlSequence(output, PASTE_MODE_ON);
  const question = pasteMarkers.request();
  if (question.length > 0) writeTtyControlSequence(output, question);
}

/** Switch paste marking off. What is read from now on proves nothing until it is on again and the terminal answers. */
export function switchPasteMarkersOff(output: TtyControlStream): void {
  pasteMarkers.forget();
  writeTtyControlSequence(output, PASTE_MODE_OFF);
}
