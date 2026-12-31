// The turn picked (the map's run, a Chat reply opened in Graph, an earlier turn clicked) is brought into view: one above
// the newest from its top, and the story stops following its end there; the newest by following the end again. A story out of sight (the map in its place on a phone, a step
// view over the turns) has no size: the picked turn is shown once the story is in sight again. The turn a reader scrolled to is
// theirs already: the address follows them, and the story stays where they put it. One concern.

import { useEffect, useRef, type MutableRefObject, type RefObject } from "react";

/** Room kept above the picked turn (px), as above a waiting card. */
const ROOM = 16;
/** How many draws a pick the story cannot reach yet is tried again on. */
const MAX_TRIES = 20;

/** Where the story shows `turn` from: its top, less the room kept above it. */
export function pickedTop(box: HTMLElement, turn: HTMLElement): number {
  return Math.floor(turn.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - ROOM);
}

/**
 * `read` holds the turn the address was just moved to because the reader scrolled to it (undefined: none); it is taken once.
 * Shows the turn of `runId` in `scroller` once per pick (undefined: none picked). The `newest` turn is shown by following
 * the story's end again; an earlier one whose top is already in the upper half of the story keeps the reader's place, else the story shows it
 * from its top, and the story stops following either way.
 */
export function useShowPicked(scroller: RefObject<HTMLDivElement | null>, runId: string | undefined, holdAt: (top: number) => void,
  newest: boolean, follow: () => void, read?: MutableRefObject<string | undefined>): void {
  const shown = useRef<string | undefined>(undefined);
  // Where the story was put for the pick: its height then and its scroll, so it is put again as the turns are read and grow.
  const settle = useRef<{ count: number; height: number; top: number }>({ count: 0, height: -1, top: -1 });
  const latest = useRef({ runId, holdAt, newest, follow });
  latest.current = { runId, holdAt, newest, follow };
  const show = useRef(() => {
    const { runId: picked, holdAt: hold, newest: isNewest, follow: toEnd } = latest.current;
    if (picked === undefined) { shown.current = undefined; return; }
    if (read?.current === picked && shown.current !== picked) {
      read.current = undefined;
      shown.current = picked;
      settle.current = { count: MAX_TRIES, height: -1, top: -1 };
      return;
    }
    const box = scroller.current;
    if (box === null || box.clientHeight === 0) return;
    const again = shown.current === picked;
    // Put again only while the story grows, the reader has not moved it, and a few times at most.
    if (again && (isNewest || settle.current.count >= MAX_TRIES || box.scrollHeight === settle.current.height || box.scrollTop !== settle.current.top)) return;
    const turn = [...box.querySelectorAll<HTMLElement>('[data-testid="turn"]')].find((item) => item.dataset.runId === picked);
    if (turn === undefined) return;
    if (!again) settle.current = { count: 0, height: -1, top: -1 };
    shown.current = picked;
    // Another pick came first: a turn read before it is a pick like any other from now on.
    if (!again && read !== undefined) read.current = undefined;
    // The newest turn is where following is: the story shows its end and follows it from there.
    if (isNewest) { toEnd(); return; }
    const top = pickedTop(box, turn);
    // In sight only with its top in the box's upper half: a head low in the box (its first lines above the composer) is no view of the turn.
    const inSight = top + ROOM >= box.scrollTop && top + ROOM < box.scrollTop + box.clientHeight / 2;
    hold(inSight ? box.scrollTop : top);
    settle.current = { count: settle.current.count + 1, height: box.scrollHeight, top: box.scrollTop };
  });
  // After every render (cheap: once shown, nothing is read), and when the story's box comes into sight.
  useEffect(() => { show.current(); });
  useEffect(() => {
    const box = scroller.current;
    if (box === null || typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(() => show.current());
    sizes.observe(box);
    return () => sizes.disconnect();
  }, [scroller]);
}
