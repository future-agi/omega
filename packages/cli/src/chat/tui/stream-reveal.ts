/**
 * Incremental reveal cadence (ST1a): pace how much of an accumulating stream is COMMITTED to the
 * rendered view, so the streaming body doesn't re-parse+repaint the whole accumulated markdown on
 * every delta (perf + flicker). Instead the caller renders only the committed prefix and advances it
 * on a bounded tick.
 *
 * `advanceReveal` is a pure step: given the full text so far, how much is already committed, the clock,
 * when the last commit happened, and the tick budget, it returns the NEXT committed length. It advances
 * one whole line at a time (never a partial line — a half-streamed line would mis-render), or by one word
 * when the tail has no newline yet, and it snaps to the full length the moment the stream ends. Pure +
 * testable; the component holds the ref/timer plumbing.
 */
/**
 * The default live cadence (ms per whole-line reveal) wired into the chat stream. Fast enough to read as
 * live typing, slow enough to coalesce sub-frame deltas into one repaint. On settle the component unmounts
 * and the transcript renders the full message, so any tail still queued at this cadence lands immediately.
 */
export const STREAM_REVEAL_CADENCE_MS = 45;

export interface AdvanceRevealInput {
  /** The whole assistant text accumulated so far. */
  readonly fullText: string;
  /** How many characters are already committed (revealed) to the view. */
  readonly committedLength: number;
  /** Current clock (ms). */
  readonly now: number;
  /** When the last commit advanced (ms); the cadence gates on `now - lastTickAt >= tickMs`. */
  readonly lastTickAt: number;
  /** The minimum interval between commits (ms). */
  readonly tickMs: number;
  /** When true, the stream has settled — commit everything at once (no lingering lag). */
  readonly streamEnded?: boolean;
}

/** The end index (exclusive) of the next word after `from`: the char past the next space, else the end. */
function nextWordBoundary(text: string, from: number): number {
  const nextSpace = text.indexOf(" ", from);
  return nextSpace >= 0 ? nextSpace + 1 : text.length;
}

/**
 * Compute the next committed length for the reveal cadence. Never returns less than the clamped current
 * commit (monotonic within a turn) and never exceeds `fullText.length`.
 */
export function advanceReveal(input: AdvanceRevealInput): number {
  const { fullText, committedLength, now, lastTickAt, tickMs, streamEnded = false } = input;
  const clamped = Math.min(Math.max(committedLength, 0), fullText.length);
  // Stream settled → reveal all of it immediately.
  if (streamEnded) {
    return fullText.length;
  }
  // Already caught up.
  if (clamped >= fullText.length) {
    return fullText.length;
  }
  // Bounded cadence: hold until the tick budget has elapsed since the last advance.
  if (now - lastTickAt < tickMs) {
    return clamped;
  }
  // Advance to the end of the next COMPLETE line (whole-line reveal — never a partial line).
  const nextNewline = fullText.indexOf("\n", clamped);
  if (nextNewline >= 0) {
    return nextNewline + 1;
  }
  // No newline ahead: the remainder is an unterminated tail line. Advance by one word so a long
  // newline-free stream still progresses (callers that must hold partial lines clamp on render).
  return nextWordBoundary(fullText, clamped);
}
