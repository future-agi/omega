import { useCallback, useRef, useState, useSyncExternalStore } from "react";

/**
 * Where the message box draws its cursor.
 *
 * The text of the chat's box comes from a store outside React (composer-draft.ts), and React draws a change of such a store at once. A
 * cursor in ordinary state is drawn one turn later, so each key drew the whole box twice. A cursor that `goesWithStore` is told in the
 * same way as the text, and both are one drawing. A box whose text comes with its props has the cursor in ordinary state, as its text has.
 */
export function usePaintedCursor(
  initial: () => number,
  goesWithStore: boolean,
): readonly [cursor: number, setCursor: (next: number) => void] {
  const [own, setOwn] = useState(initial);
  const store = useRef<{ at: number; readonly listeners: Set<() => void> } | undefined>(undefined);
  store.current ??= { at: own, listeners: new Set() };
  const kept = store.current;
  const subscribe = useCallback(
    (listener: () => void) => {
      kept.listeners.add(listener);
      return () => void kept.listeners.delete(listener);
    },
    [kept],
  );
  const shared = useSyncExternalStore(subscribe, () => kept.at);
  const setCursor = useCallback(
    (next: number): void => {
      if (!goesWithStore) {
        setOwn(next);
        return;
      }
      if (kept.at === next) return;
      kept.at = next;
      for (const listener of kept.listeners) listener();
    },
    [goesWithStore, kept],
  );
  return [goesWithStore ? shared : own, setCursor];
}
