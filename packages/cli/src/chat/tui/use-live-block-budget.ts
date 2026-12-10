import { measureElement, useStdout, type DOMElement } from "ink";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { installLiveRegionCap } from "./live-region-cap.js";
import { liveBlockRowBudget, liveRegionRowLimit } from "./live-viewport.js";

/**
 * Rows assumed for the rest of the live region until the first layout has been measured. The live
 * block is not mounted on the first frame (no turn runs yet), so this only matters for a turn that
 * starts before the App's first commit; it is deliberately generous (composer, footer, status, banners).
 */
export const LIVE_CHROME_FALLBACK_ROWS = 12;

type BoxRef = RefObject<DOMElement | null>;

export interface LiveBlockBudget {
  /** The App's root box (the whole repainting region; `<Static>` output is positioned outside it). */
  readonly rootRef: BoxRef;
  /** The box that wraps the live streaming block — the only child allowed to shrink under the hard cap. */
  readonly liveRef: BoxRef;
  /** The full-screen transcript region (viewport + its hints): it takes whatever rows the fixed-height root has left. */
  readonly windowRef: BoxRef;
  /** Rows the live block may paint. */
  readonly maxRows: number;
}

const heightOf = (ref: BoxRef): number => (ref.current !== null ? measureElement(ref.current).height : 0);

/**
 * F16 — keeps Ink's repainting region shorter than the terminal, in two layers:
 *
 * 1. SOFT budget (`maxRows`): after every App commit, measure the rows the rest of the region takes
 *    (composer and its menus, footer, status bar, queue, todo panel, banners, overlays — whatever is on
 *    screen) and hand the streaming block the remainder, so it plans its tail under an "↑ N earlier
 *    lines" note instead of being cut.
 * 2. HARD cap (scrollback mode, see live-region-cap.ts): inside Ink's layout pass of EVERY commit, a
 *    region taller than `rows - 1` gets a Yoga `maxHeight` before the paint: the live block gives way
 *    first, and chrome still taller than that keeps its bottom rows (X01), so no frame reaches `rows`. That
 *    covers the frames the soft budget cannot: the commit that grows the chrome is painted before any
 *    effect runs, and a popup that grows inside its own component re-renders no App.
 */
export function useLiveBlockBudget(rows: number, fullscreen = false): LiveBlockBudget {
  const rootRef = useRef<DOMElement | null>(null);
  const liveRef = useRef<DOMElement | null>(null);
  const windowRef = useRef<DOMElement | null>(null);
  const [chromeRows, setChromeRows] = useState(LIVE_CHROME_FALLBACK_ROWS);
  useLayoutEffect(() => {
    if (rootRef.current === null) return;
    const measured = Math.max(0, heightOf(rootRef) - heightOf(liveRef) - heightOf(windowRef));
    setChromeRows((previous) => (previous === measured ? previous : measured));
  });

  // Read at layout time (during a commit), so it always sees the rows and mode this render committed.
  // Ink clears the screen only when a frame reaches `stdout.rows`; a stream with no height (a pipe, a test
  // stdout) is never cleared, so nothing is capped there (X01: a guessed 24 would clip for no reason).
  const { stdout } = useStdout();
  const heightKnown = typeof stdout?.rows === "number";
  const limitRef = useRef<number | undefined>(undefined);
  limitRef.current = fullscreen || !heightKnown ? undefined : liveRegionRowLimit(rows);
  useLayoutEffect(() => installLiveRegionCap({
    root: () => rootRef.current,
    limit: () => limitRef.current
  }), []);

  return { rootRef, liveRef, windowRef, maxRows: liveBlockRowBudget(rows, chromeRows) };
}
