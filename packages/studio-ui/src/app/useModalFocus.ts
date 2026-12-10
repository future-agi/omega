// A modal sheet's focus: one concern. While the sheet is open, Tab and Shift+Tab stay inside it (the page behind is
// not reachable by keyboard, as `aria-modal` tells assistive technology) and reach every stop in it: the sheet moves
// focus itself, since Safari's own Tab skips buttons and links unless the person turned on full keyboard access, and
// would leave the sheet from its only field. Escape closes it wherever focus is unless a child handles the key; closing
// restores focus to the underlying modal or the opener. A list shown as a page rather than a sheet passes `enabled` false:
// nothing is trapped and leaving the page does not move focus.

import { useContext, useEffect, useRef, type RefObject } from "react";
import { ModalSlot, ownsModalFocus, register, release, shown, topMountedModal } from "./modal-stack.js";
import { useInitialModalFocus } from "./modal-stack-focus.js";

export { modalOver, ownsModalFocus } from "./modal-stack.js";

const FOCUSABLE = "a[href], button, input, select, textarea, summary, [tabindex]";

/**
 * The elements Tab reaches inside `root`, in order (enabled and shown). A radio group is one stop, as in the browser:
 * its checked radio (or its first, when none is), and the arrow keys move within it.
 */
export function tabStops(root: ParentNode): HTMLElement[] {
  const shown = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) =>
    (element.tabIndex >= 0 || !element.matches("[tabindex]")) &&
    !element.matches(":disabled") && !element.closest("fieldset:disabled") && !element.closest("[hidden], [inert]") &&
    !element.matches("[tabindex='-1']") && !inClosedDetails(element) &&
    (element.getClientRects().length > 0 || element === document.activeElement));
  return shown.filter((element, index) => radioStop(element as HTMLInputElement, shown.slice(0, index), shown));
}

/**
 * Whether the element is the content of a closed <details> (its own summary is not): the browser shows none of it and
 * does not focus it, though Chrome still gives it boxes. A Tab loop that took it for a stop would focus nothing and stay put.
 */
function inClosedDetails(element: HTMLElement): boolean {
  for (let details = element.closest("details"); details !== null; details = details.parentElement?.closest("details") ?? null) {
    if (!details.open && !(element.tagName === "SUMMARY" && element.parentElement === details)) return true;
  }
  return false;
}

/** Whether a radio is its group's Tab stop (anything that is not a radio in a named group is a stop). */
function radioStop(element: HTMLInputElement, before: readonly HTMLElement[], all: readonly HTMLElement[]): boolean {
  if (element.tagName !== "INPUT" || element.type !== "radio" || element.name === "") return true;
  const group = all.filter((other) => (other as HTMLInputElement).type === "radio" && (other as HTMLInputElement).name === element.name) as HTMLInputElement[];
  const checked = group.find((radio) => radio.checked);
  if (checked !== undefined) return checked === element;
  return !before.some((other) => group.includes(other as HTMLInputElement));
}

/**
 * Where Tab goes from `active` inside a sheet whose stops are `stops`: the next (or, backwards, the previous) stop,
 * around to the other end at either edge, back inside when focus is outside; undefined only in a sheet with no stop.
 */
export function tabTarget<T>(stops: readonly T[], active: T | null, backwards: boolean): T | undefined {
  if (stops.length === 0) return undefined;
  const at = active === null ? -1 : stops.indexOf(active);
  if (at < 0) return backwards ? stops[stops.length - 1] : stops[0];
  return stops[(at + (backwards ? stops.length - 1 : 1)) % stops.length];
}

/**
 * `initial` (third): the control that takes focus when the frame opens (or when it changes, as to Try again), unless focus is in
 * a dialog over it. A frame that is not `aria-modal` (a drawer beside the workspace) keeps Tab and Escape only while
 * focus is in it, so the workspace beside it keeps its own keys.
 * `enabled` (fourth, or third in the short form `(root, onEscape, enabled)`): false traps nothing and moves no focus.
 * A frame not yet on the page when the hook runs (its ref still null) is not in the open stack; its keys are still
 * handled once it is there, and its opener gets focus back when it closes, unless another surface has focus by then.
 * `beneath`: a sheet a link opens (Compare) goes under a shown sheet even while focus is in that sheet.
 */
export function useModalFocus(root: RefObject<HTMLElement>, onEscape?: () => void, third?: string | boolean, fourth = true, beneath = false): void {
  const initial = typeof third === "string" ? third : undefined;
  const enabled = typeof third === "boolean" ? third : fourth;
  const escape = useRef(onEscape);
  const slot = useContext(ModalSlot);
  escape.current = onEscape;
  useEffect(() => {
    const frame = root.current;
    // With no frame and no page to focus in (a render outside a browser), there is nothing to trap or give back.
    if (!enabled || (frame === null && (typeof document === "undefined" || typeof HTMLElement === "undefined"))) return;
    const modal = frame?.getAttribute?.("aria-modal") === "true";
    const slotted = modal && slot !== null;
    const previous = !slotted && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (modal) register(frame!, slot, beneath);
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const element = root.current;
      if (element === null || !shown(element) || !ownsModalFocus(element)) return;
      if (element.getAttribute("aria-modal") !== "true" && !element.contains(document.activeElement)) return;
      if (event.key === "Escape" && escape.current !== undefined) {
        // Capture runs before React's key handlers. A marked child gets first use of Escape.
        if (event.target instanceof Element && element.contains(event.target.closest("[data-local-escape]"))) return;
        event.preventDefault();
        escape.current();
        return;
      }
      if (event.key !== "Tab") return;
      // A stop that does not take focus (the browser refused it) is passed over, so Tab never stays put.
      const stops = tabStops(element);
      let from = document.activeElement as HTMLElement | null;
      for (let tries = 0; tries < stops.length; tries += 1) {
        const target = tabTarget(stops, from, event.shiftKey);
        if (target === undefined) return;
        event.preventDefault();
        target.focus();
        if (document.activeElement === target) return;
        from = target;
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      const restore = (opener: HTMLElement | null) => {
        const active = document.activeElement;
        // Removing a focused frame drops focus to the body; leave focus alone if another surface has it. With no frame
        // to ask, focus still on the opener is the opener's.
        if (active !== document.body && (frame === null ? active !== opener : !frame.contains(active))) return;
        const underneath = frame === null && active === opener ? undefined : topMountedModal();
        const target = underneath && !underneath.contains(opener) ? tabStops(underneath)[0] : opener;
        if (target?.isConnected) target.focus();
      };
      if (slotted) release(frame!, restore);
      else {
        if (modal) release(frame!);
        restore(previous);
      }
    };
  }, [root, enabled]);
  useInitialModalFocus(root, initial, enabled);
}
