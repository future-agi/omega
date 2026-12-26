import { SECOND_TAP_MS } from "./held-key.js";
import { createReadingClock } from "./reading-clock.js";

/**
 * The Enter that answers the trust card is often pressed twice or held down. The composer is back by then with the
 * text typed at the card, so that Enter must not send it: the person has not seen it in the composer yet. The chat says
 * so. The guard in front of all keys (terminal-input-guard.ts) keeps back most of these presses already, by the clock.
 *
 * Time is counted only while the terminal is being read (`reading-clock.ts`). The session starts right after the card
 * closes and can keep the process busy for seconds; keys pressed meanwhile arrive late, all at once, and still belong
 * to the answer.
 */

/** Enter does not send the kept text for this long after the card closes. */
export const TRUST_ENTER_HOLD_MS = SECOND_TAP_MS;
/** After that, an Enter this soon after the last one is still the same held key. */
export const TRUST_ENTER_REPEAT_MS = SECOND_TAP_MS;

export interface TrustEnterHold {
  /** The card was answered with Enter while `kept` waited for the composer. */
  answered(kept: string): void;
  /** Unsent text came back to the composer and turned `before` into `after`: that is not an edit by the person. */
  returned(before: string, after: string): void;
  /** The guard kept an Enter back: the key can still be down. */
  dropped(): void;
  /** Whether this Enter belongs to the card's answer. An edit to the text ends the hold at once. */
  holds(draft: string): boolean;
  end(): void;
}

export function createTrustEnterHold(): TrustEnterHold {
  /** The text at the card, and what it became when unsent messages came back. */
  let kept: Set<string> | undefined;
  const sinceClose = createReadingClock(TRUST_ENTER_HOLD_MS);
  const sinceEnter = createReadingClock(TRUST_ENTER_REPEAT_MS);
  const end = (): void => {
    sinceClose.stop();
    sinceEnter.stop();
    kept = undefined;
  };
  return {
    answered(text) {
      kept = new Set([text]);
      sinceClose.restart();
      sinceEnter.restart();
    },
    returned(before, after) {
      if (kept?.has(before)) kept.add(after);
    },
    dropped() {
      if (kept !== undefined) sinceEnter.restart();
    },
    holds(draft) {
      if (kept === undefined) return false;
      if (!kept.has(draft) || (!sinceClose.counting() && !sinceEnter.counting())) {
        end();
        return false;
      }
      sinceEnter.restart();
      return draft.trim() !== "";
    },
    end,
  };
}
