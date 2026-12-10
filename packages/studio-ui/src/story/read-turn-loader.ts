// The story's hook for the turn the reader scrolls to (read-turn.ts): its watcher is a separate chunk, read when the
// story first watches, outside the page's initial load size (build/budgets.mjs). While it loads, or when it does not,
// the map shows the turn picked, as before a scroll.

import { useEffect, useRef, type RefObject } from "react";
import type { ReadTurn } from "./read-turn.js";

/** Says the turn the reader scrolls to while `on`; `shownKey` names the turns shown, so new ones are watched. */
export function useReadTurn(scroller: RefObject<HTMLElement | null>, shownKey: string, onRead: ((runId: string) => void) | undefined, on: boolean): void {
  const latest = useRef(onRead);
  latest.current = onRead;
  const watch = useRef<ReadTurn | undefined>(undefined);
  const wanted = on && onRead !== undefined;
  useEffect(() => {
    const box = scroller.current;
    if (!wanted || box === null) return;
    let gone = false;
    void import("./read-turn.js").then(({ watchReadTurn }) => {
      if (!gone) watch.current = watchReadTurn(box, (runId) => latest.current?.(runId));
    }, () => undefined);
    return () => { gone = true; watch.current?.stop(); watch.current = undefined; };
  }, [scroller, wanted]);
  useEffect(() => { watch.current?.sync(); }, [shownKey]);
}
