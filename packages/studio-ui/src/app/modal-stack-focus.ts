// A modal frame's first focus, under the open modal stack's rule (app/modal-stack.ts): the control a frame names takes
// focus when the frame opens (or when the name changes, as to Try again), unless a sheet is over the frame or focus is in
// a dialog opened after it. useModalFocus (app/useModalFocus.ts) runs it for its `initial`; a frame that keeps its Tab
// loop and Escape in useModalFocus's short form `(root, onEscape, enabled)` runs it beside that call.

import { useEffect, type RefObject } from "react";
import { modalOver } from "./modal-stack.js";

/** Preserve the opening order for frames without an active modal taking precedence. */
function focusOver(element: HTMLElement): boolean {
  const other = document.activeElement?.closest("[role$=dialog], dialog");
  // Following `element`, and not inside it (DOCUMENT_POSITION_FOLLOWING without DOCUMENT_POSITION_CONTAINED_BY).
  return other != null && (element.compareDocumentPosition(other) & 20) === 4;
}

/** Focus `initial` (a selector inside the frame) once the frame opens with nothing over it; a covered frame waits. */
export function useInitialModalFocus(root: RefObject<HTMLElement>, initial: string | undefined, enabled = true): void {
  useEffect(() => {
    const element = root.current;
    if (!enabled || initial === undefined || element === null) return;
    const focus = () => element.querySelector<HTMLElement>(initial)?.focus();
    // Covered (a sheet opened after this frame, or any modal over a drawer beside the page): focus waits until the
    // person comes back to this frame with nothing over it.
    if (modalOver(element) !== undefined) {
      const resume = () => {
        if (modalOver(element) !== undefined) return;
        element.removeEventListener("focusin", resume);
        focus();
      };
      element.addEventListener("focusin", resume);
      return () => element.removeEventListener("focusin", resume);
    }
    if (!focusOver(element)) focus();
  }, [root, enabled, initial]);
}
