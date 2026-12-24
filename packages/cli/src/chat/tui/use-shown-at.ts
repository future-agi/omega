import { useEffect, useRef, type RefObject } from "react";

/** Longer than Ink holds a frame back, so its timer runs first. */
export const FRAME_DRAWN_MS = 50;

/**
 * When the first frame of this component was drawn, in `Date.now()` time; infinitely late until then. A start that
 * keeps the process busy draws the frame long after the component was made, and keys typed in between were not
 * typed at it. The timer runs only after such a busy moment, behind the one that draws the frame.
 */
export function useShownAt(): RefObject<number> {
  const shownAt = useRef(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const timer = setTimeout(() => {
      shownAt.current = Date.now();
    }, FRAME_DRAWN_MS);
    return () => clearTimeout(timer);
  }, []);
  return shownAt;
}
