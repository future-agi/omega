// A cut label keeps its whole text one hover away (STUDIO-10X calm rule 15): one concern, a hook. A card's words may be
// cut twice: by the text itself (a preview shortened to 48 characters) and by CSS (one line with an ellipsis, a name
// clamped to two lines). This gives the element the full text as its title whenever either has happened, measured
// once it is drawn, again when the web fonts arrive and whenever its box changes. Uncut text gets no title.

import { useEffect, useRef, useState, type RefObject } from "react";

/** Whether an element's text runs past its box (sideways for one line, downwards for a clamped one). */
export function isCut(element: Pick<HTMLElement, "scrollWidth" | "clientWidth" | "scrollHeight" | "clientHeight">): boolean {
  return element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1;
}

/** The ref to put on the element and the title it should carry: `full` when the text was shortened or is cut by CSS. */
export function useCutTitle<T extends HTMLElement>(full: string | undefined, short: string | undefined): [RefObject<T>, string | undefined] {
  const ref = useRef<T>(null);
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (element === null || full === undefined) return undefined;
    let live = true;
    const check = () => { if (live) setCut(isCut(element)); };
    check();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(check);
    observer?.observe(element);
    void document.fonts?.ready.then(check);
    return () => { live = false; observer?.disconnect(); };
  }, [full, short]);
  return [ref, full !== undefined && (full !== short || cut) ? full : undefined];
}
