/**
 * Which keys are handed on in the turn of the event loop in which they arrive.
 *
 * Our Ink hands every key on two turns later. The reason holds: when a stopped process goes on, Node hands over the keys typed
 * meanwhile first and the signal that it was stopped up to a turn later, and a question must know of the stop before it takes such a
 * key for an answer. While many agents work, or a command prints without pause, a turn is long, and each letter waits for two of them.
 *
 * So this says yes only where a key can answer nothing, and in every doubt no:
 * - the message box itself has the keys ({@link boxHasKeys}), and no question stands on the screen, comes up or has just gone;
 * - the read holds nothing but text, Backspace, arrows and the wheel. Enter, Esc, Tab, Ctrl, Alt and a paste go the usual way;
 * - many agents work ({@link agentStep}) or a command prints without pause ({@link commandPrinted}), and the program has not stood still.
 * Our Ink adds: nothing overtakes a key that still waits, and nothing right after another program had the terminal.
 */
import { lastQuestionAt, questionIsOnScreen } from "./terminal-input-guard.js";

/** So long after a question came up or went away the usual way holds. */
const AROUND_A_QUESTION_MS = 1_000;
/** With so many steps within so long, many agents work. */
const MANY_STEPS = 5;
const WITHIN_MS = 5_000;
/** With so many pieces of output within so long, a command prints without pause. */
const MANY_PIECES = 5;
const PIECES_WITHIN_MS = 1_000;
/** Longer than this without any turn that we know of: it may have been stopped. */
const STOOD_STILL_MS = 250;

/** Text, Backspace, an arrow without another key, the wheel, and no-button mouse motion. */
const HARMLESS =
  /^(?:[\p{L}\p{M}\p{N}\p{P}\p{S} \x7f]|\x1b\[[ABCD]|\x1b\[<(?:35|6[45]);\d{1,5};\d{1,5}M)+$/u;

/** With so many stream/thinking/tool events within so long, a single turn is actively streaming. */
const STREAM_EVENTS = 2;
const STREAM_WITHIN_MS = 2_000;

let boxes = 0;
let usualUntil = Number.NEGATIVE_INFINITY;
let steps: readonly number[] = [];
let turnAt = Number.NEGATIVE_INFINITY;
let pieces: readonly number[] = [];
/** When output came again after a pause that can have been a stop. */
let wentOnAt = Number.NEGATIVE_INFINITY;
let streamTicks: readonly number[] = [];
/** When streaming/working activity resumed after a pause that could have been SIGSTOP/SIGCONT. */
let streamWentOnAt = Number.NEGATIVE_INFINITY;

/** A question is about to come up. Whoever asks calls it at that moment, before anything is drawn. */
export function aroundAQuestion(): void {
  usualUntil = performance.now() + AROUND_A_QUESTION_MS;
}

/** The message box has the keys, until the function this returns is called. */
export function boxHasKeys(): () => void {
  boxes += 1;
  aroundAQuestion(); // what stood there before may have been a question
  return () => {
    boxes -= 1;
    aroundAQuestion();
  };
}

/** An agent took a step. */
export function agentStep(): void {
  turnAt = performance.now();
  steps = [...steps.slice(1 - MANY_STEPS), turnAt];
}

/**
 * A piece of what a command prints has come. The pieces are a clock of their own: the first one after a stop comes before the keys that
 * were typed meanwhile, and must not hide that the program stood still.
 */
export function commandPrinted(): void {
  const now = performance.now();
  if (now - (pieces.at(-1) ?? Number.NEGATIVE_INFINITY) > STOOD_STILL_MS) wentOnAt = now;
  pieces = [...pieces.slice(1 - MANY_PIECES), now];
}

/**
 * Model streaming, reasoning, or tool execution made progress during the active turn.
 * Uses the same anti-SIGCONT guard as {@link commandPrinted}: a burst right after a pause
 * cannot mask that the process may have been stopped.
 */
export function streamActivity(): void {
  const now = performance.now();
  if (now - (streamTicks.at(-1) ?? Number.NEGATIVE_INFINITY) > STOOD_STILL_MS) {
    streamWentOnAt = now;
  }
  streamTicks = [...streamTicks.slice(1 - STREAM_EVENTS), now];
}

/** A command has printed without pause until now. */
const printsOn = (now: number): boolean =>
  pieces.length === MANY_PIECES &&
  now - pieces[0]! < PIECES_WITHIN_MS &&
  now - pieces.at(-1)! <= STOOD_STILL_MS &&
  now - wentOnAt > STOOD_STILL_MS;

/** The active turn has been streaming/working continuously without a process pause. */
const streamsOn = (now: number): boolean =>
  streamTicks.length === STREAM_EVENTS &&
  now - streamTicks[0]! < STREAM_WITHIN_MS &&
  now - streamTicks.at(-1)! <= STREAM_WITHIN_MS &&
  now - streamWentOnAt > STOOD_STILL_MS;

/** Whether `read`, which has just come from the terminal, may be handed on now. Asked right before it is. */
export function mayHandOnNow(read: string): boolean {
  const now = performance.now();
  const stoodStill = now - turnAt > STOOD_STILL_MS;
  turnAt = now;
  const manyWork = steps.length === MANY_STEPS && now - steps[0]! < WITHIN_MS;
  return (
    boxes === 1 &&
    !questionIsOnScreen() &&
    now > usualUntil &&
    now - lastQuestionAt() > AROUND_A_QUESTION_MS &&
    ((manyWork && !stoodStill) || printsOn(now) || (streamsOn(now) && !stoodStill)) &&
    HARMLESS.test(read)
  );
}
