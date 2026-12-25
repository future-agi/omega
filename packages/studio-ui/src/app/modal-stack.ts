// The open modal stack and its one rule (`modalOver`): which shown modal sheet is over a frame, so only the top sheet takes
// focus, handles Tab and Escape, or gives focus back to its opener. Frames join it through useModalFocus (app/useModalFocus.ts);
// component focus effects and shortcuts ask `ownsModalFocus` before they move focus.

import { createContext } from "react";

// A chunk's loading shell and its loaded replacement are one sheet: the replacement takes the shell's place, so a
// sheet opened over the shell stays over the loaded sheet.
interface ModalEntry { order: number | undefined; frame: HTMLElement | undefined; opener: HTMLElement | null }
/** One per lazy chunk instance: what its shell and its loaded view register under. */
export type ModalSlotEntry = ModalEntry;
export const newModalSlot = (): ModalSlotEntry => ({ order: undefined, frame: undefined, opener: null });
export const ModalSlot = createContext<ModalSlotEntry | null>(null);
let opened = 0;
// Top first, shared by keyboard ownership and paint order.
const openModals: ModalEntry[] = [];

function paint(frame: HTMLElement, zIndex: string): void {
  if (!frame.closest(".studio")) return;
  const parent = frame.parentElement;
  // A backdrop and its card paint as one layer.
  (parent?.matches(".sheet-backdrop,.reconnect-overlay") ? parent : frame).style.zIndex = zIndex;
}

// The bottom sheet keeps its CSS layer; each sheet over it is raised by its depth.
const repaint = () => openModals.forEach(({ frame }, i, { length }) => paint(frame!, ++i < length ? `${30 + length - i}` : ""));

export function register(frame: HTMLElement, slot: ModalSlotEntry | null, beneath = false): void {
  const entry = slot !== null && !openModals.includes(slot) ? slot : newModalSlot();
  if (entry.order === undefined) {
    entry.order = placeFor(frame, beneath);
    entry.opener = document.activeElement as HTMLElement | null;
  }
  entry.frame = frame;
  openModals.push(entry);
  openModals.sort((a, b) => b.order! - a.order!);
  repaint();
}

/** A new place: on top, or for `beneath`, under the shown sheets that do not contain the frame. */
function placeFor(frame: HTMLElement, beneath: boolean): number {
  if (beneath) for (let i = openModals.length - 1; i >= 0; i--) {
    const { frame: other, order } = openModals[i]!;
    if (!other!.contains(frame) && shown(other!)) return (order! + (openModals[i + 1]?.order ?? order! - 1)) / 2;
  }
  return ++opened;
}

export function release(frame: HTMLElement, onClose?: (opener: HTMLElement | null) => void): void {
  const i = openModals.findIndex((entry) => entry.frame === frame);
  if (i < 0) return;
  const entry = openModals.splice(i, 1)[0]!;
  paint(frame, "");
  repaint();
  // Keep the last frame's identity to distinguish its release from a replacement's release.
  queueMicrotask(() => {
    if (entry.frame !== frame || openModals.includes(entry)) return;
    const opener = entry.opener;
    entry.frame = entry.order = undefined;
    entry.opener = null;
    onClose?.(opener);
  });
}

/** Shown: on the page, not hidden or inert, and laid out (or holding focus, where nothing is laid out). */
export function shown(element: Element): boolean {
  return element.isConnected && element.closest("[hidden], [inert]") === null &&
    (element.getClientRects().length > 0 || element.contains(document.activeElement));
}

/** The top shown modal sheet. */
export function topMountedModal(): HTMLElement | undefined {
  return openModals.find(({ frame }) => shown(frame!))?.frame;
}

/**
 * THE modal-stack rule: the shown modal over `node` (a frame, or anything on the page), or undefined when nothing is
 * over it. A frame in the open stack is covered by a shown sheet opened after it (its shell and its loaded replacement
 * count as one); anything else, as a drawer beside the page or the composer, by any shown modal that does not contain
 * it. A frame may take initial focus, handle Tab and Escape, or restore its opener only while nothing is over it.
 */
export function modalOver(node: Element): HTMLElement | undefined {
  for (const { frame } of openModals) {
    if (frame!.contains(node)) return undefined;
    if (shown(frame!)) return frame;
  }
  // Outside the stack, a modal that does not use this hook covers it too: an open modal <dialog>, the modal focus is
  // in, or a shown `aria-modal` sheet.
  if (typeof document.querySelector !== "function") return undefined; // a stand-in document with no page to search
  const tracked = (element: Element) => openModals.some((entry) => entry.frame === element);
  const dialog = document.querySelector<HTMLElement>('dialog[aria-modal="true"][open]');
  const candidates = [dialog, document.activeElement?.closest<HTMLElement>('[aria-modal="true"]'),
    ...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')];
  return candidates.find((element): element is HTMLElement => element != null && !tracked(element) && !element.contains(node) &&
    (element === dialog || shown(element))) ?? undefined;
}

/**
 * Whether a key pressed now is for the page: no shown modal is over it. A shortcut asks this wherever focus is, since a click
 * on a sheet's own text leaves the focus on the page behind it. `node`: something in the page that has the shortcut, which
 * may itself be a sheet on a narrow window.
 */
export function keysReach(node: Element | null = null): boolean {
  const place = node ?? globalThis.document?.body;
  return place == null || modalOver(place) === undefined;
}

/** Whether `node` may take focus now: nothing is over it (`modalOver`). */
export function ownsModalFocus(node: Element | null | undefined): node is Element {
  return node != null && modalOver(node) === undefined;
}
