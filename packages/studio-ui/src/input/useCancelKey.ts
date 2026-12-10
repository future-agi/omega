// ⌘. (Ctrl+. outside macOS) as the composer's Cancel and Stop buttons say (STUDIO-10X §6.4, §10): one concern. While the
// composer shows Cancel (a turn runs) or Stop (a turn is paused), the key does exactly what that button does, wherever
// the cursor is: in the ask box (typing stays allowed while a turn runs), on the page, on a card. It is heard first (a
// capture listener on the window), so the page's other key paths see it handled and do nothing more: the page's own
// ⌘. waits for the run it reads to say it can stop, which a turn that has just started may not say yet, and a key that
// does nothing beside a button that says it works is a dead key. A modal sheet over the page keeps its own keys.

import { useEffect, useRef } from "react";

/** Whether a keydown is ⌘. (or Ctrl+.), with no other modifier. */
export function isCancelKey(event: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && (event.key === "." || event.code === "Period");
}

/** While `active`, ⌘. calls `onCancel` (the button's own handler). */
export function useCancelKey(active: boolean, onCancel: () => void): void {
  const handler = useRef(onCancel);
  handler.current = onCancel;
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || !isCancelKey(event)) return;
      if (document.querySelector('[aria-modal="true"]') !== null) return;
      event.preventDefault();
      handler.current();
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [active]);
}
