// A key that is held down (one concern). A browser sends it again some thirty times a second, and presses a focused button again
// each time. The question that is decided makes room for the next one at once, so the same key would decide that one too. So
// where a person decides something, a key does it once for each time it goes down; writing in a field goes on as it is.

import type { KeyboardEvent } from "react";

const FIELD = "input, textarea, select, [contenteditable=true]";
/** Fields where Enter makes a line, except in a reason: there it rejects (DecisionCard.tsx). */
const LINES = 'textarea:not([data-testid="decision-reason"]), [contenteditable=true]';

/** Whether this event is a held key again that would press, send or choose something. */
export function heldKeyActs(
  event: Pick<
    KeyboardEvent,
    "key" | "repeat" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "target"
  >,
): boolean {
  if (!event.repeat) return false;
  const target = event.target as Element | null;
  const within = (selector: string) => target?.closest?.(selector) != null;
  if (event.key === "Enter")
    return (
      event.metaKey || event.ctrlKey || !(within(LINES) || (event.shiftKey && within("textarea")))
    );
  // A letter or a digit; the space bar presses a button when it is let go, once.
  return (
    event.key.length === 1 &&
    event.key !== " " &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    !within(FIELD)
  );
}

/** Takes such an event: nothing happens, here or further up. True when it did. */
export function stopHeldKey(event: KeyboardEvent): boolean {
  if (!heldKeyActs(event)) return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}
