import type { GuardableEmitter } from "./terminal-input-guard.js";
import { TERMINAL_REPLY_WINDOW_MS } from "./terminal-input.js";

/**
 * Puts the terminal's answer to `ATTRIBUTES_QUERY` back together when a link delivers it in more than one read.
 *
 * Ink delivers an escape sequence that is unfinished at the end of a read as it is, so an answer cut in two arrived as
 * two events that looked like typing: `[?64;1` and `;2c` landed in the message box, and the chat never learned what the
 * terminal is. The bytes of an answer have no keys between them, so what comes after its first part is the rest of it.
 */

const ESC = "\u001b";
/** An answer from its first character on: `ESC [ ?` or `ESC [ >`, numbers, `c`, or `$y` for the state of a mode. */
const ANSWER = /^\u001b\[[?>][0-9;]*(?:c|\$y)/;
/** The first part of one. No key starts with `ESC [ ?` or `ESC [ >`; `ESC` is a key, and `ESC [` is Alt+[. */
const FIRST_PART = /^\u001b(?:\[(?:[?>][0-9;]*\$?)?)?$/;
/** A first part longer than `ESC [` is no key. */
const isNoKey = (firstPart: string): boolean => firstPart.length > 2;
/** Longer than any answer (xterm's, the longest known, has 36 characters). */
const ANSWER_MAX = 64;
/** How long the rest of an answer may take. It has left the terminal already: only the link is between the two. */
const REST_WAIT_MS = 1_000;
/**
 * How long a lone `ESC` may be the start of an answer before it is the Esc key. Far below COMPOSER_ALT_ENTER_MS: the
 * message box reads Enter that soon after Esc as Alt+Enter, so an Esc held for longer would turn a send into a new line.
 */
export const ESC_WAIT_MS = 10;

/**
 * Put this in front of the input guard on Ink's stdin emitter: the guard and the key handlers get each answer whole.
 *
 * With `asked`, `ESC` and `ESC [` wait for the rest too, until the answer has come or its time is over. Returns the
 * uninstaller.
 */
export function joinSplitAnswers(emitter: GuardableEmitter, asked: boolean): () => void {
  const emit = emitter.emit;
  let expectedUntil = asked ? Date.now() + TERMINAL_REPLY_WINDOW_MS : 0;
  /** The part that waits, and how many of its characters were delivered already: the `ESC` taken for the Esc key. */
  let part = "";
  let delivered = 0;
  let stopWaiting = (): void => undefined;

  const deliver = (event: string): void => {
    if (event.startsWith(`${ESC}[>`) && ANSWER.test(event)) expectedUntil = 0; // the second and last answer
    emit.call(emitter, "input", event);
  };
  const wait = (next: string, sent: number): void => {
    stopWaiting();
    part = next;
    delivered = sent;
    const lone = next === ESC && sent === 0;
    const timer = setTimeout(
      () => {
        if (!lone) return giveUp();
        // The chat may have been busy for the whole wait: first read what has come in the meantime.
        const afterRead = setImmediate(giveUp);
        stopWaiting = () => clearImmediate(afterRead);
      },
      lone ? ESC_WAIT_MS : REST_WAIT_MS,
    );
    stopWaiting = () => clearTimeout(timer);
  };
  /** Nothing more belongs to the waiting part: keys are delivered, the first part of an answer is dropped. */
  const release = (): void => {
    stopWaiting();
    const keys = delivered === 0 && isNoKey(part) ? "" : part.slice(delivered);
    part = "";
    if (keys.length > 0) deliver(keys);
  };
  const giveUp = (): void => {
    if (part !== ESC || delivered > 0) {
      release();
      return;
    }
    wait(ESC, 1); // the Esc key, or an answer whose rest is late: that must still not be typed
    deliver(ESC);
  };

  const joined: GuardableEmitter["emit"] = function (this: GuardableEmitter, event, ...args) {
    if (event !== "input") return emit.call(this, event, ...args);
    const raw = String(args[0] ?? "");
    if (part !== "") {
      const text = part + raw;
      const answer = ANSWER.exec(text)?.[0];
      if (answer !== undefined) {
        stopWaiting();
        part = "";
        deliver(answer);
        if (text.length > answer.length) deliver(text.slice(answer.length));
        return true;
      }
      if (text.length <= ANSWER_MAX && FIRST_PART.test(text)) {
        wait(text, delivered);
        return true;
      }
      release();
    }
    if (FIRST_PART.test(raw) && (isNoKey(raw) || Date.now() < expectedUntil)) {
      wait(raw, 0);
      return true;
    }
    deliver(raw);
    return true;
  };
  emitter.emit = joined;
  return () => {
    stopWaiting();
    part = "";
    if (emitter.emit === joined) emitter.emit = emit;
  };
}
