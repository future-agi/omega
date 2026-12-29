import { useRef, useState } from "react";

/**
 * T1 — state the key handler FOLDS, not merely paints.
 *
 * React commits state asynchronously and Ink repaints the whole tree per commit, so any value a
 * keypress reads out of `useState` is one commit behind. Two keypresses inside one commit window
 * therefore fold the SAME base and overwrite each other — which is exactly the defect that ate the
 * user's typing, and it is not specific to the draft: the dropdown selection, the reverse-search
 * query and the vim mode are all folded once per keypress too.
 *
 * `read()` is authoritative at the instant of the keypress; the first element is the painted copy
 * that render uses. Anything the handler only PAINTS (the blink, a footer note) stays
 * ordinary `useState` — the distinction is deliberate.
 *
 * T7 — this lives in its own module because the same defect class has two homes. The Composer folds
 * the draft one keypress at a time; App CONSUMES that draft from its own mirror (`onChange`) in the
 * busy-Tab queue, the double-Esc steer flush, the idle-Esc clear and the `$EDITOR` round-trip. Both
 * need the identical answer, and two answers to one problem in one surface is how this regrows — so
 * there is exactly one hook and both import it.
 *
 * The setter also accepts an updater function, resolved against the LIVE ref rather than the painted
 * copy. `setInput((draft) => draft + text)` from an overlay collecting stray input must append to
 * what the user has actually typed, not to what React last painted; a plain `useState` updater would
 * queue against React's own pending value, which the ref must stay in step with either way.
 */
export function useLiveState<T>(initial: T): readonly [T, (next: T | ((prev: T) => T)) => void, () => T] {
  const ref = useRef(initial);
  const [painted, setPainted] = useState(initial);
  const set = (next: T | ((prev: T) => T)): void => {
    const resolved = typeof next === "function" ? (next as (prev: T) => T)(ref.current) : next;
    // Every typed letter puts several of these back to what they are already. React would draw the caller once more for that.
    if (Object.is(resolved, ref.current)) return;
    ref.current = resolved;
    setPainted(resolved);
  };
  return [painted, set, () => ref.current];
}
