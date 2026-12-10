// The field being edited in a fork form stays in view above the form's sticky "Fork from here / Cancel" bar: when it
// takes the focus, when it grows as the person types, and when the screen gets shorter (a phone's on-screen keyboard,
// which shrinks the window or the visual viewport). Scrolling an element into view does not count the sticky bar, and
// a resize scrolls nothing, so the form's scroll box is moved here by exactly what the bar or the keyboard covers.

import { useEffect, type RefObject } from "react";

/** Room kept between the field and the bar (or the screen's edge). */
const GAP = 8;

/** The fork form around `element`: the nearest ancestor whose own child is the sticky actions bar. */
export function forkStageOf(element: HTMLElement): { readonly stage: HTMLElement; readonly bar: HTMLElement } | undefined {
  for (let node: HTMLElement | null = element; node !== null; node = node.parentElement) {
    const bar = [...node.children].find((child) => child.classList.contains("fork-actions-bar"));
    if (bar instanceof HTMLElement) return { stage: node, bar };
  }
  return undefined;
}

function scrollerOf(element: HTMLElement): HTMLElement | undefined {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && node.scrollHeight > node.clientHeight) return node;
  }
  return undefined;
}

/**
 * How far to scroll down (positive) or up (negative) so `field` sits between `ceiling` and `floor`. A field taller than
 * that room keeps its top in view.
 */
export function scrollToFit(field: { readonly top: number; readonly bottom: number }, ceiling: number, floor: number): number {
  if (field.bottom > floor) return Math.max(0, Math.min(field.bottom - floor, field.top - ceiling));
  if (field.top < ceiling) return field.top - ceiling;
  return 0;
}

/** Where the cursor is drawn: the last box of the selection, if the browser draws one. */
function caretOf(): DOMRect | undefined {
  const selection = document.getSelection();
  return selection === null || selection.rangeCount === 0 ? undefined : [...selection.getRangeAt(0).getClientRects()].at(-1);
}

/** Scrolls the focused field in `stage` (not the bar's own buttons) to sit above `bar` and on screen. */
export function keepFieldAboveBar(stage: HTMLElement, bar: HTMLElement): void {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !stage.contains(active) || bar.contains(active)) return;
  const field = active.closest<HTMLElement>(".cm-editor") ?? active;
  // A code editor's own scroll box is capped (a share of the screen), so a shorter screen can leave the cursor under the
  // editor's own fold while the editor itself is above the bar: the cursor first comes into view inside the editor.
  const inner = field === active ? null : field.querySelector<HTMLElement>(".cm-scroller");
  const innerCaret = inner === null ? undefined : caretOf();
  if (inner !== null && innerCaret !== undefined) {
    const room = inner.getBoundingClientRect();
    const within = scrollToFit(innerCaret, room.top + GAP, room.bottom - GAP);
    if (within !== 0) inner.scrollTop += within;
  }
  const scroller = scrollerOf(field);
  if (scroller === undefined) return;
  const view = window.visualViewport;
  const area = scroller.getBoundingClientRect();
  const viewTop = view === null ? 0 : view.offsetTop, viewBottom = view === null ? window.innerHeight : view.offsetTop + view.height;
  const floor = Math.min(bar.getBoundingClientRect().top, area.bottom, viewBottom) - GAP;
  const ceiling = Math.max(area.top, viewTop) + GAP;
  // In a code editor taller than the room, the cursor is what must show.
  const box = field.getBoundingClientRect();
  const caret = field === active || box.height <= floor - ceiling ? undefined : caretOf();
  const target = caret ?? box;
  const by = scrollToFit(target, ceiling, floor);
  if (by !== 0) scroller.scrollTop += by;
}

/** Keeps the field in focus in the fork form around `inside` above its sticky bar; returns what stops it. */
export function watchFieldAboveBar(inside: HTMLElement): () => void {
  const found = forkStageOf(inside);
  if (found === undefined) return () => undefined;
  const { stage, bar } = found;
  let frame = 0;
  const check = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => keepFieldAboveBar(stage, bar));
  };
  stage.addEventListener("focusin", check);
  stage.addEventListener("input", check);
  window.addEventListener("resize", check);
  window.visualViewport?.addEventListener("resize", check);
  return () => {
    cancelAnimationFrame(frame);
    stage.removeEventListener("focusin", check);
    stage.removeEventListener("input", check);
    window.removeEventListener("resize", check);
    window.visualViewport?.removeEventListener("resize", check);
  };
}

/** watchFieldAboveBar for a component's element while it is shown. */
export function useKeepFieldAboveBar(inside: RefObject<HTMLElement | null>): void {
  useEffect(() => inside.current === null ? undefined : watchFieldAboveBar(inside.current), [inside]);
}
