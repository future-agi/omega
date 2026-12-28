// ↑ and ↓ through earlier inputs (LG-030): one concern. `older` and `newer` step through this viewer's kept
// inputs for the project's entry, newest first; stepping back past the newest returns what was being typed before the
// first ↑. The list is read again each time an input is kept (a turn sent in this conversation is the newest at
// once, with the composer still on screen), and a new list starts again from what is being typed. Nothing here
// sends a request; the inputs come from this browser only.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Json } from "../state/json-patch.js";
import { keptVersion, onInputKept, recalledInputs, useRecallList } from "./recall.js";

export interface Recall<T> {
  /** Which earlier input shows (0 is the newest), or -1 for what is being typed. */
  readonly position: number;
  readonly count: number;
  /** Steps to an earlier (`older`) or later (`newer`) input; false when there is none that way. */
  step(direction: "older" | "newer", current: T): boolean;
  /** Typing again leaves the recalled list. */
  leave(): void;
}

export function useRecall<T>(entryId: string, show: (value: Json) => void, restore: (typed: T) => void): Recall<T> {
  const list = useRecallList(entryId);
  const version = useSyncExternalStore(onInputKept, keptVersion, keptVersion);
  // `version` is the reason to read the list again: it moves each time an input is kept.
  const earlier = useMemo(() => recalledInputs(list), [list, version]);
  const [position, setPosition] = useState(-1);
  useEffect(() => { setPosition(-1); }, [earlier]);
  const typed = useRef<T | undefined>(undefined);
  const step = useCallback((direction: "older" | "newer", current: T) => {
    const next = position + (direction === "older" ? 1 : -1);
    if (next < -1 || next >= earlier.length) return false;
    if (position === -1) typed.current = current;
    setPosition(next);
    if (next === -1) { if (typed.current !== undefined) restore(typed.current); } else show(earlier[next]!);
    return true;
  }, [earlier, position, restore, show]);
  const leave = useCallback(() => setPosition(-1), []);
  return { position, count: earlier.length, step, leave };
}
