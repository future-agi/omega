/**
 * The keys of the Ctrl-T transcript pager at an approval card that came up over it. They are letters, and while the pager
 * is open there is no message line on the screen, so such a letter is no text and no answer. `q` closes the pager
 * underneath, as it was meant to. After each of them the card waits again before it takes a key: the next one may be
 * aimed at the pager too.
 */

/** The pager's close key (TranscriptPager: `q`, Esc and Ctrl-T close it; only `q` is printable). */
const PAGER_CLOSE_KEY = "q";

export interface CoveredPagerKey {
  /** The key was the pager's close key: close the pager underneath the card. */
  readonly closesPager: boolean;
  /** What the card says about the key (it was not typed and decided nothing). */
  readonly notice: string;
}

/** How a printable key that reached a card over the transcript pager is handled. Pure. */
export function coveredPagerKey(text: string): CoveredPagerKey {
  const closesPager = text === PAGER_CLOSE_KEY;
  return {
    closesPager,
    notice: closesPager
      ? "q closed the transcript under this card · nothing was answered"
      : "that key was for the transcript under this card · nothing was answered"
  };
}
