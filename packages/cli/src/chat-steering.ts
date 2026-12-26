/**
 * chat-steering — two-lane non-destructive steering for the `omega chat` turn loop.
 *
 * THE PROBLEM. The chat loop reads one line per turn, runs the agent, streams the reply,
 * then loops. A barge-in (Ctrl-C) aborts the in-flight turn. Today that abort is *terminal*:
 * the partial assistant text is preserved in history (the transcript is not corrupted), but
 * the user's next line is treated as an unrelated fresh prompt. The model has no signal that
 * the human deliberately cut it off to REDIRECT — so it may either ignore the abandoned work
 * or, worse, blindly resume the very approach the user was trying to stop.
 *
 * THE TWO LANES.
 *   - Lane 1 (primary work): the interrupted turn's partial output, already carried forward in
 *     `history`. Non-destructive — nothing is thrown away.
 *   - Lane 2 (steering): the user's next line, folded here with an explicit barge-in frame so
 *     the model treats it as a course-correction OVER the preserved work, re-evaluating before
 *     resuming. The DURABLE TRANSCRIPT keeps the clean user line; only the model's transient
 *     turn input carries the frame (the same "model sees augmented, transcript stores clean"
 *     split the `@file` mention path already uses).
 *
 * This module is pure + deterministic (no I/O, no clock): the chat loop owns the lifecycle
 * (set on interrupt, consume on the next turn) and this file owns only the framing logic, so
 * it is unit-testable in isolation and adds zero behavior when no interrupt occurred.
 */

import type { Message } from "@omega/core";
import { isRowInChat } from "./chat/folded-rows.js";
import { typedWords } from "./chat/steer-delivery.js";
import { opensTranscriptTurn, syntheticTurnTag } from "./chat/transcript-turns.js";
import { saysTurnEnded } from "./chat/turn-work-done.js";
import { turnWorkOf } from "./chat/turn-work.js";

/** Marker that the immediately-preceding turn was interrupted by a user barge-in. */
export interface SteerContext {
  /** The turn index that was interrupted — surfaced in the frame for legibility. */
  readonly interruptedTurn: number;
  /**
   * Count of assistant characters streamed before the abort. `0` means the user barged in
   * before any output was produced (a pure "stop, do something else"); `> 0` means there is
   * partial work above worth re-evaluating rather than discarding.
   */
  readonly partialChars: number;
}

/** A frame that waits for the next message, with what the interrupted turn left in the chat: its question and every row after it. */
export interface ArmedSteer extends SteerContext {
  readonly rows: readonly Pick<Message, "role" | "content">[];
}

/** The last question of the chat and every row after it. */
export function lastTurnRows(history: readonly Message[]): readonly Message[] {
  const at = history.map(({ role }) => role).lastIndexOf("user");
  return at < 0 ? [] : history.slice(at);
}

/** The frame for the next message; none when the chat did not keep the interrupted turn. */
export function armSteer(steer: SteerContext, history: readonly Message[], question: string): ArmedSteer | undefined {
  const rows = lastTurnRows(history);
  return rows[0]?.content === question ? { ...steer, rows } : undefined;
}

/**
 * Whether the chat still ends with the interrupted turn. `/rewind`, `/clear`, `/new` and the resume of another session
 * take it away; then nothing in the conversation was interrupted, and the frame would tell the model otherwise.
 */
export function endsWithInterruptedTurn(history: readonly Message[], steer: Pick<ArmedSteer, "rows">): boolean {
  const start = history.length - steer.rows.length;
  return steer.rows.every(({ role, content }, at) => {
    const row = history[start + at];
    return row?.role === role && row.content === content;
  });
}

/** The rows a saved session gives back when it is opened again. */
const savedRows = (rows: readonly Message[]): readonly Message[] => rows.filter(({ role }) => role === "user" || role === "assistant");

/**
 * The turn that `/continue` goes on with, also in a chat that was opened again: the last one that ended without an answer and
 * whose steps the chat still has, or the last of all when an older version kept a list of them only. `at` is its last row.
 * Undefined for a turn that no person began.
 */
export function turnToGoOn(history: readonly Message[]): { readonly message: string; readonly at: number } | undefined {
  const last = history.map(({ role }) => role).lastIndexOf("assistant");
  const withSteps = history.map((row) => turnWorkOf(row) !== undefined).lastIndexOf(true);
  const at = withSteps >= 0 || history.slice(last + 1).some(({ role }) => role === "user") || !saysTurnEnded(String(history[last]?.content)) ? withSteps : last;
  if (at < 0) return undefined;
  const asked = history.slice(0, at).filter((row) => opensTranscriptTurn(row) && typeof row.content === "string" && typedWords(row.content) === row.content).at(-1);
  return asked === undefined || syntheticTurnTag(asked) !== undefined ? undefined : { message: String(asked.content), at };
}

/**
 * Whether the full-screen chat still has the turn that `/continue` would run again, also in a `/compact` summary. After
 * `/rewind`, or in another session, it has not: running it there would do work the user took back. `/resume` of the same
 * session reads its rows anew.
 */
export function keepsInterruptedTurn(history: readonly Message[], rows: readonly Message[]): boolean {
  return rows.some((row) => isRowInChat(history, row)) || (rows.length > 0 && endsWithInterruptedTurn(savedRows(history), { rows: savedRows(rows) }));
}

/**
 * Fold a deliberate barge-in steer into the model's transient turn input. Returns `input`
 * unchanged semantics-wise for the human (the transcript stores the clean line); the returned
 * string is ONLY what the model sees this turn.
 *
 * Deterministic: identical `(input, steer)` always yields an identical frame.
 */
export function foldSteeringInput(input: string, steer: SteerContext): string {
  const situation =
    steer.partialChars > 0
      ? "The user interrupted your previous response mid-stream (barge-in). Your partial work from that turn is in the conversation above."
      : "The user interrupted you before your answer was finished (barge-in).";
  return [
    `[steering] ${situation} The message below is a deliberate course-correction, not a new unrelated request. Re-evaluate your approach against it FIRST — do not blindly resume the interrupted path; keep whatever partial work is still correct and change course where the user is redirecting you.`,
    "",
    input
  ].join("\n");
}

/**
 * The one-line marker shown to the human after a barge-in, replacing a "fresh start" mental
 * model with the truthful "your next message steers from here" one. Kept here so the UX copy
 * and the folding logic stay in one place and cannot drift apart.
 */
export function steerableInterruptNotice(): string {
  return "  ⊘ interrupted — stopped mid-turn. The session is intact; your next message steers from here (it won't restart from scratch).";
}
