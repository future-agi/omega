// The Subagents panel under 1200 px: one concern. There the panel lies over Chat instead of beside it, so it is a modal,
// as Studio's sheets are (app/useModalFocus.ts, whose stops it matches; kept apart so the page's first load does not
// grow): `aria-modal`, Tab and Shift+Tab stay in the panel, everything else on
// the page is inert (the message box, Send and the header take no focus or click), and a scrim covers the page. Esc
// closes it (the panel's own handler, focus being in it), as does a click on the scrim; once it closes, the page takes
// input again and focus goes back to where it was when the panel opened. A printable key typed while the modal is open
// (but Space, which the panel's controls take, and a key typed in a text box of the panel) closes it and goes to Chat's
// message box, focused, as typed text. From 1200 px the panel sits beside the chat, which stays usable: Tab and Shift+Tab
// with focus in the panel still go around its own controls; the rest of this does not apply.

import { useContext, useEffect, useRef, useState, type RefObject } from "react";
import { ModalSlot, ownsModalFocus, register, release } from "../app/modal-stack.js";

const FOCUSABLE = "a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex='-1'])";

/**
 * The elements Tab reaches in the panel, in order: enabled, shown and not taken out of the order (`tabindex="-1"`: the
 * tree's other rows and its chevrons; the tree is one stop). The panel holds no radio group.
 */
function tabStops(panel: HTMLElement): HTMLElement[] {
  return [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.getAttribute("tabindex") !== "-1" &&
    !element.matches(":disabled") && !element.closest("[hidden], [inert]") &&
    (element.getClientRects().length > 0 || element === document.activeElement));
}

/** Where Tab goes from `active`: the next (or previous) stop, around at either edge, back in from outside. */
function tabTarget(stops: readonly HTMLElement[], active: HTMLElement | null, backwards: boolean): HTMLElement | undefined {
  if (stops.length === 0) return undefined;
  const at = active === null ? -1 : stops.indexOf(active);
  if (at < 0) return backwards ? stops[stops.length - 1] : stops[0];
  return stops[(at + (backwards ? stops.length - 1 : 1)) % stops.length];
}

/** Below this width the panel covers the chat: a modal. */
export const SUBAGENTS_MODAL_QUERY = "(max-width: 1199.98px)";

/** Marks the scrim, which stays clickable while the page around it is inert. */
export const SUBAGENTS_SCRIM_ATTRIBUTE = "data-subagents-scrim";

/** What had focus before a Subagents panel opened: a panel that replaces another returns focus there, not to the first's row. */
let outerOpener: HTMLElement | null = null;

function openerNow(): HTMLElement | null {
  if (typeof document === "undefined" || !(document.activeElement instanceof HTMLElement)) return null;
  const active = document.activeElement;
  if (active.closest('[data-testid="subagents-drawer"]') !== null) return outerOpener;
  outerOpener = active === document.body ? null : active;
  return outerOpener;
}

function narrowNow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(SUBAGENTS_MODAL_QUERY).matches;
}

/**
 * Makes the panel at `root` a modal while the window is narrower than 1200 px, and returns whether it is one. Focus is
 * the panel's to place (its tree focuses a row); Tab is kept inside, Esc with focus outside the panel (a click on its
 * text leaves focus on the page) calls `close`, a printable key calls `close(true)` and is typed into Chat's message box,
 * and otherwise focus returns to the element that had it when the panel opened, when the panel closes. From 1200 px,
 * Tab with focus in the panel goes around its own controls.
 */
export function useSubagentsModal(root: RefObject<HTMLElement | null>, close: () => void): boolean {
  const [narrow, setNarrow] = useState(narrowNow);
  const slot = useContext(ModalSlot);
  // Where focus was when the panel opened: read before the panel's own effects move it in.
  const [opener] = useState(openerNow);
  const closing = useRef(close);
  closing.current = close;
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(SUBAGENTS_MODAL_QUERY);
    const change = () => setNarrow(query.matches);
    change();
    query.addEventListener?.("change", change);
    return () => query.removeEventListener?.("change", change);
  }, []);
  // A key typed into the modal, for Chat's message box once the panel has closed.
  const typed = useRef<{ readonly box: HTMLTextAreaElement; readonly text: string } | undefined>(undefined);
  useEffect(() => {
    const panel = root.current;
    if (panel === null) return;
    // Use the shell's place when it registered. The passive drawer shell has no place, so a sheet already above it
    // also stays above the replacement.
    if (narrow) register(panel, slot, slot !== null);
    let made: Made[] | undefined;
    const sync = (takeFocus: boolean) => {
      if (!ownsModalFocus(panel)) {
        if (made !== undefined) restore(made);
        made = undefined;
        return false;
      }
      if (narrow && made === undefined) {
        if (takeFocus && !panel.contains(document.activeElement)) tabStops(panel)[0]?.focus();
        made ??= inertAround(panel);
      }
      return true;
    };
    sync(true);
    // When the upper sheet closes, its focus handoff (or the next key from the body) lets the panel claim modality.
    const onFocus = () => { sync(true); };
    if (narrow) document.addEventListener("focusin", onFocus, true);
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const inside = panel.contains(document.activeElement);
      // Beside the chat, only Tab from inside a panel takes that panel's own path.
      if ((!narrow && (event.key !== "Tab" || !inside)) || !sync(false)) return;
      if (narrow && event.key === "Escape" && !event.isComposing && !inside) {
        event.preventDefault();
        closing.current();
        return;
      }
      const box = narrow ? typedFor(event, panel) : undefined;
      if (box !== undefined) {
        event.preventDefault();
        typed.current = { box, text: event.key };
        // Closed keeping focus where it goes (the drawer host's close(keepFocus)): the message box, below.
        (closing.current as (keepFocus?: boolean) => void)(true);
        return;
      }
      if (event.key !== "Tab") return;
      const target = tabTarget(tabStops(panel), document.activeElement as HTMLElement | null, event.shiftKey);
      if (target === undefined) return;
      event.preventDefault();
      target.focus();
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      if (narrow) {
        document.removeEventListener("focusin", onFocus, true);
        restoreFocus.current = ownsModalFocus(panel);
        release(panel);
      }
      if (made !== undefined) restore(made);
    };
  }, [narrow, root, slot]);
  // On close (unmount), return focus to the page only if the modal owned it when it closed.
  useEffect(() => () => {
    if (!restoreFocus.current) return;
    const key = typed.current;
    if (key !== undefined && key.box.isConnected && ownsModalFocus(key.box)) typeInto(key.box, key.text);
    else if (opener?.isConnected === true && ownsModalFocus(opener)) opener.focus();
  }, [opener]);
  return narrow;
}

/**
 * Chat's message box, when `event` is a printable key the modal at `panel` does not take: one character with no Ctrl, Alt
 * or Meta, not Space (the panel's buttons and rows take it), not in a text box of the panel, not mid-composition.
 */
function typedFor(event: KeyboardEvent, panel: HTMLElement): HTMLTextAreaElement | undefined {
  if (event.key.length !== 1 || event.key === " " || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return undefined;
  const active = document.activeElement;
  if (active !== null && panel.contains(active) && active.closest('input, textarea, select, [contenteditable="true"]') !== null) return undefined;
  const box = document.getElementById("chat-input");
  return box instanceof HTMLTextAreaElement && !box.disabled && !box.readOnly ? box : undefined;
}

/** Focuses `box` and types `text` at its caret, as the browser would (React's onChange reads the input event). */
function typeInto(box: HTMLTextAreaElement, text: string): void {
  box.focus();
  const start = box.selectionStart ?? box.value.length;
  const end = box.selectionEnd ?? start;
  const value = `${box.value.slice(0, start)}${text}${box.value.slice(end)}`;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, value);
  box.setSelectionRange(start + text.length, start + text.length);
  box.dispatchEvent(new Event("input", { bubbles: true }));
}

interface Made { readonly element: HTMLElement; readonly ariaHidden: string | null }

/** Makes every element beside the panel and beside each of its ancestors inert, but for the scrim; returns what it changed. */
function inertAround(panel: HTMLElement): Made[] {
  const made: Made[] = [];
  for (let node: HTMLElement = panel; node.parentElement !== null && node !== document.body; node = node.parentElement) {
    for (const sibling of node.parentElement.children) {
      if (sibling === node || !(sibling instanceof HTMLElement) || sibling.hasAttribute("inert") || sibling.hasAttribute(SUBAGENTS_SCRIM_ATTRIBUTE)) continue;
      if (sibling.tagName === "SCRIPT" || sibling.tagName === "STYLE" || sibling.tagName === "LINK") continue;
      made.push({ element: sibling, ariaHidden: sibling.getAttribute("aria-hidden") });
      sibling.setAttribute("inert", "");
      sibling.setAttribute("aria-hidden", "true");
    }
  }
  return made;
}

function restore(made: readonly Made[]): void {
  for (const { element, ariaHidden } of made) {
    element.removeAttribute("inert");
    if (ariaHidden === null) element.removeAttribute("aria-hidden"); else element.setAttribute("aria-hidden", ariaHidden);
  }
}
