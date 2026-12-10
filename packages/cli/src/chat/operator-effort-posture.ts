import { canonicalChatEffortMode, type ChatEffortMode } from "./operator-effort.js";

// ── GATE-RW-204: fast mode must give back what it took ───────────────────────────────────────────
//
// `/fast on` is advertised as TEMPORARY — it drops the session to `low` for a few turns and then
// hands the operator's own posture back. It could not: the state carried a single `effort` field, so
// entering fast mode OVERWROTE the explicit selection and leaving it had nothing to consult and fell
// back to the hard-coded default `medium`. An operator who chose `high` got `medium` back, silently.
//
// The repair is one extra field — the posture fast mode displaced — and these two pure transitions
// over it, so the `/fast` slash command and the `/config fast=` assignment cannot drift apart. The
// hold is deliberately narrow: entering fast mode twice does not re-take (the second entry would
// capture `low` and erase the real posture), and any explicit `/effort` DROPS the hold, because a
// fresh selection is the operator's new posture and restoring over it would undo their command.

export interface ChatEffortPosture {
  readonly fastMode: boolean;
  readonly effort: ChatEffortMode;
  /** The effort `/fast on` displaced and owes back, or undefined when fast mode is holding nothing. */
  readonly effortBeforeFast: ChatEffortMode | undefined;
}

/** The same three fields as they sit on the mutable session state. `ChatOperatorState` extends this,
 *  so the posture module — not the state module — owns what a posture is made of. */
export interface MutableChatEffortPosture {
  fastMode: boolean;
  effort: ChatEffortMode;
  effortBeforeFast: ChatEffortMode | undefined;
}

/** The effort a fast-mode exit falls back to when nothing was displaced. */
const DEFAULT_EFFORT: ChatEffortMode = "medium";

/**
 * Turn fast mode on or off, carrying the displaced posture across the toggle.
 *
 * On (from off): hold the current effort and drop to `low`. Nothing is held when the posture is
 * already `low` — `low` and fast mode are the same rung, so there is no deeper effort to owe back.
 * On (already on): a no-op for the hold; re-taking it would capture `low` and lose the real posture.
 * Off: restore the held posture if there is one. With nothing held this keeps the historical
 * behaviour — a `low` posture resets to `medium`, anything else is already the operator's choice and
 * is left exactly as it stands.
 */
export function applyFastModePosture(current: ChatEffortPosture, next: boolean): ChatEffortPosture {
  if (next) {
    if (current.fastMode) {
      return { fastMode: true, effort: current.effort, effortBeforeFast: current.effortBeforeFast };
    }
    const displaced = canonicalChatEffortMode(current.effort) === "low" ? undefined : current.effort;
    return { fastMode: true, effort: "low", effortBeforeFast: displaced };
  }
  if (current.effortBeforeFast !== undefined) {
    return { fastMode: false, effort: current.effortBeforeFast, effortBeforeFast: undefined };
  }
  const effort = canonicalChatEffortMode(current.effort) === "low" ? DEFAULT_EFFORT : current.effort;
  return { fastMode: false, effort, effortBeforeFast: undefined };
}

/**
 * Apply an explicit effort selection. It replaces the posture outright — including anything fast
 * mode was holding — because the operator has just said what they want; a later `/fast off` must not
 * reach past that command and reinstate a posture they moved off deliberately. `low` and fast mode
 * stay the same rung, so selecting `low` turns fast mode on and any other rung turns it off.
 */
export function applyExplicitEffortPosture(effort: ChatEffortMode): ChatEffortPosture {
  return { fastMode: canonicalChatEffortMode(effort) === "low", effort, effortBeforeFast: undefined };
}

/** Read the posture triple off any state-shaped object (the session state is mutable; this view is not). */
export function readEffortPosture(state: ChatEffortPosture): ChatEffortPosture {
  return { fastMode: state.fastMode, effort: state.effort, effortBeforeFast: state.effortBeforeFast };
}

/** Write a computed posture back onto the mutable session state, in place. */
export function writeEffortPosture(state: MutableChatEffortPosture, posture: ChatEffortPosture): void {
  state.fastMode = posture.fastMode;
  state.effort = posture.effort;
  state.effortBeforeFast = posture.effortBeforeFast;
}
