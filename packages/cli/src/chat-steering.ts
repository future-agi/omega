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
      : "The user interrupted you before you produced any output (barge-in).";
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
