/**
 * Key ROUTING for an approval card that replaced the Ctrl-T transcript pager — one concern, no Ink and
 * no React, so the rule is testable on its own. It decides nothing about the card's options.
 *
 * WHY THE PAGER IS DIFFERENT FROM EVERY OTHER OVERLAY A CARD CAN TAKE OVER
 *
 * A card that preempts an overlay hands the person's stray typing to the composer draft (T4): the card
 * replaced the composer, and the sentence they were writing must survive it. But the pager is a
 * reading mode whose keys are LETTERS — `q` closes it, `j`/`k`/`g`/`G`/space/`b` scroll, `/` `n` `N`
 * search, `r` toggles raw — and while it is open the composer is not even on screen. So a letter that
 * reaches a card over the pager is a pager key, never a sentence. Measured on the real TUI (PTY flow
 * f0023, flow-pager-approval-race): the pager's `q` landed in the hidden draft; because that counted as
 * "typing at the card", the Esc meant to close the pager passed the arrival barrier and DENIED the
 * command (F20); and after the card cleared, Enter sent `q` to the model.
 *
 * The rule for such a card:
 *  - printable input is never draft text and never a decision;
 *  - `q`, the pager's close key, closes the pager underneath (the card stays), so the person lands on
 *    the composer once the card is answered — which is what they asked for;
 *  - every such key proves the person is still aiming at the pager, so the card goes back behind its
 *    arrival barrier with a fresh window: the Esc / Enter / arrow that follows was aimed there too and
 *    is spent handing the keys over, exactly like the keys in flight when the card first appeared.
 * Ctrl-C (deny + stop), and every key once the person has turned to the card, are unchanged.
 */

/** The pager's close key (TranscriptPager: `q`, Esc and Ctrl-T close it; only `q` is printable). */
const PAGER_CLOSE_KEY = "q";

export interface CoveredPagerKey {
  /** The key was the pager's close key: close the pager underneath the card. */
  readonly closesPager: boolean;
  /** What the card says about the key (it was not typed and decided nothing). */
  readonly notice: string;
}

/** How a printable key that reached a card over the transcript pager, or the `/diff` list, is handled. Pure. */
export function coveredPagerKey(text: string, pager = "transcript pager"): CoveredPagerKey {
  const closesPager = text === PAGER_CLOSE_KEY;
  return {
    closesPager,
    notice: closesPager
      ? `q closed the ${pager} under this card — nothing was typed or decided · answer the card: ↑/↓ choose, enter confirm, esc deny`
      : `that key was for the ${pager} under this card — nothing was typed or decided · answer the card: ↑/↓ choose, enter confirm, esc deny`
  };
}
