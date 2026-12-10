// Browser Back closes an open overlay (the caller popover, the phone's ☰ menu) instead of leaving the page. While `open` is true the
// overlay keeps one history entry of its own for the same address, so the router (which follows popstate and hashchange) reads the same
// route; Back takes that entry off and closes the overlay. Closing it any other way (Escape, Close, a click outside) takes its entry
// back off, unless something was added after it (a route changed while it was open), so history is left as it was: opening and closing
// any number of times adds nothing. A close that comes from a link (a tap or click on an `a[href]`, or `toLink` set by the caller)
// empties the entry in place instead of stepping back: a step back is asynchronous and could land after the link's own navigation and
// undo it. The entry is added a moment after the overlay opens, so an open React undoes at once (StrictMode) adds none, and not until a
// previous overlay's step back has landed, so a quick reopen is never closed by the last close's traversal. Framed by a host
// (omega-embed/1), the host's history is its own: nothing is added.

import { useEffect, useRef } from "react";
import { isEmbedded } from "./embed.js";

/** A mark for this overlay's history entry: 16 random hex digits from the browser's crypto source (kept across a reload of the tab). */
function overlayMark(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The key an overlay's history entry carries in `history.state`. */
export const BACK_CLOSES_KEY = "omegaPanel";

/** Whether the current history entry is the one an overlay added (`mark`). */
export function backClosesEntry(mark: string | undefined): boolean {
  const state: unknown = window.history.state;
  return mark !== undefined && typeof state === "object" && state !== null && Object.hasOwn(state, BACK_CLOSES_KEY)
    && (state as Readonly<Record<string, unknown>>)[BACK_CLOSES_KEY] === mark;
}

/** A step back this module asked for and has not yet seen land; the next overlay's entry waits for it. */
let settling: Promise<void> | undefined;

/** Steps back over an overlay's entry, keeping `settling` until the traversal lands (or a short while, should it never). */
function stepBack(): void {
  const landed = new Promise<void>((resolve) => {
    const finish = () => { window.removeEventListener("popstate", finish); clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, 400);
    window.addEventListener("popstate", finish);
  });
  settling = landed;
  void landed.then(() => { if (settling === landed) settling = undefined; });
  window.history.back();
}

export interface BackClosesOptions {
  /** Set true by the caller when the close comes from a tap on a link outside the overlay (read when the overlay closes). */
  readonly toLink?: { readonly current: boolean } | undefined;
}

/**
 * Keeps a history entry while `open`, and calls `close` when Back takes it off. The returned `leave` runs `then` (a sign-out's or
 * an accepted key's reload) once the entry is off, so the reloaded page's first Back is the user's own rather than a step to the same
 * address; with no entry it runs `then` at once.
 */
export function useBackCloses(open: boolean, close: () => void, options: BackClosesOptions = {}): (then: () => void) => void {
  const latest = useRef(close);
  latest.current = close;
  const toLink = options.toLink;
  const mark = useRef<string | undefined>(undefined);
  const leaving = useRef(false);
  useEffect(() => {
    if (!open || isEmbedded()) return undefined;
    leaving.current = false;
    const own = `overlay-${overlayMark()}`;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const add = () => {
      timer = setTimeout(() => {
        if (!live) return;
        if (settling !== undefined) { void settling.then(() => { if (live) add(); }); return; }
        mark.current = own;
        window.history.pushState({ [BACK_CLOSES_KEY]: own }, "");
      }, 0);
    };
    add();
    // Whether the latest press or click landed on a link: a close it causes must not step back over the link's navigation.
    let linked = false;
    const press = (event: Event) => {
      linked = event.target instanceof Element && event.target.closest("a[href]") !== null;
      if (linked) setTimeout(() => { linked = false; }, 0);
    };
    const back = () => { if (!leaving.current && mark.current === own && !backClosesEntry(own)) latest.current(); };
    window.addEventListener("popstate", back);
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("click", press, true);
    return () => {
      live = false;
      clearTimeout(timer);
      window.removeEventListener("popstate", back);
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("click", press, true);
      if (leaving.current || mark.current !== own) return;
      mark.current = undefined;
      if (!backClosesEntry(own)) return;
      if (linked || toLink?.current === true) window.history.replaceState(null, ""); else stepBack();
    };
  }, [open, toLink]);
  return (then) => {
    if (leaving.current) return;
    if (!backClosesEntry(mark.current)) { then(); return; }
    leaving.current = true;
    window.addEventListener("popstate", () => then(), { once: true });
    window.history.back();
  };
}
