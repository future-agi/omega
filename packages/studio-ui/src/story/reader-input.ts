// Whose scroll moved the story (STUDIO-10X §6.4 "Running"): one concern. The story stops following only when the reader
// scrolls it. A scroll is the reader's when they just did something that scrolls: a wheel or a touch on the story, a key
// that scrolls or moves focus (arrows, Page Up and Down, Home, End, Space outside a text field; Tab), a press on the
// story's own scrollbar or a middle-button press. While the story is changing (a row arrives, a card folds, a panel opens
// beside it, the composer folds) nothing else is: the page's own moves then (its follow, a clamp, a layout) were read as
// the reader's when judged by how far the scroll moved against how much the story changed size (verify6: "↓ 1 new step"
// in WebKit with nobody scrolling, 3 of 6 runs, after six rounds of tightening that bound). Once the story has been still
// for a while (several frames and `STILL_MS`), a scroll that moved by more than any change of size is the reader's even
// with no input the page saw: assistive technology bringing what it reads into view, a find in the page, a test driver.

/** How long after the reader's last input a scroll is still theirs: a wheel's or a key's smooth scroll ends well within it. */
export const READER_HOLD_MS = 1000;
/** How long, and how many frames, the story must have been still for a scroll with no input to be the reader's. */
export const STILL_MS = 400;
export const STILL_FRAMES = 3;

const SCROLL_KEYS: ReadonlySet<string> = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Spacebar"]);

/** Whether a key the reader pressed can scroll the story: a scroll key outside a text field, or Tab (focus moves into view). */
export function scrollsKey(key: string, target: EventTarget | null): boolean {
  if (key === "Tab") return true;
  if (!SCROLL_KEYS.has(key)) return false;
  const element = target as { closest?: (selector: string) => unknown } | null;
  return typeof element?.closest !== "function" || element.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])") === null;
}

/** Where the story stood: its scroll, its content's height and its box's. */
export interface StoryPlace {
  readonly top: number;
  readonly height: number;
  readonly view: number;
}

export interface ScrollSeen {
  /** The reader did something that scrolls just now. */
  readonly active: boolean;
  /** The story has been still (nothing in it changed, nothing changed its size) for a while. */
  readonly still: boolean;
  /** Where the story stood when it last looked (undefined before its first look), and where it stands now. */
  readonly was: StoryPlace | undefined;
  readonly now: StoryPlace;
  /** Where the story's own last move put it, until that move's event came. */
  readonly moved: number | undefined;
}

/**
 * Whether a move of the story's scroll is the reader's. Never the story's own move, nor a scroll that did not move. The
 * reader's when they just did something that scrolls; with no input of theirs, only once the story has been still and
 * the scroll moved by more than the story and its box changed size since it last looked.
 */
export function readersScroll({ active, still, was, now, moved }: ScrollSeen): boolean {
  if (moved !== undefined && now.top === moved) return false;
  if (was === undefined) return active;
  if (now.top === was.top) return false;
  if (active) return true;
  if (!still) return false;
  const resized = Math.abs(now.height - was.height) + Math.abs(now.view - was.view);
  return Math.abs(now.top - was.top) > resized + 1;
}

export interface ReaderInput {
  /** The reader did something that scrolls within the last `READER_HOLD_MS`, or holds the scrollbar now. */
  readonly active: () => boolean;
  /** A pointer is currently pressed down inside `box` (between pointerdown and pointerup/pointercancel). */
  readonly pressing: () => boolean;
  readonly stop: () => void;
}

/** Watches what the reader does that scrolls `box`. */
export function watchReaderInput(box: HTMLElement, now: () => number = () => performance.now()): ReaderInput {
  let last = Number.NEGATIVE_INFINITY;
  let held = false;
  let down = false;
  const mark = () => { last = now(); };
  const onKey = (event: KeyboardEvent) => { if (scrollsKey(event.key, event.target)) mark(); };
  // The scrollbar is the box itself (a press on its content is a click, never a scroll); a middle press autoscrolls.
  const onDown = (event: PointerEvent) => { if (event.button === 0) down = true; if (event.target === box || event.button === 1) { held = true; mark(); } };
  const onUp = () => { down = false; if (held) { held = false; mark(); } };
  const passive = { passive: true } as const;
  box.addEventListener("wheel", mark, passive);
  box.addEventListener("touchstart", mark, passive);
  box.addEventListener("touchmove", mark, passive);
  box.addEventListener("pointerdown", onDown);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pointerup", onUp, true);
  window.addEventListener("pointercancel", onUp, true);
  window.addEventListener("blur", onUp);
  return {
    active: () => held || now() - last <= READER_HOLD_MS,
    pressing: () => down,
    stop: () => {
      box.removeEventListener("wheel", mark);
      box.removeEventListener("touchstart", mark);
      box.removeEventListener("touchmove", mark);
      box.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
      window.removeEventListener("blur", onUp);
    }
  };
}

export interface Stillness {
  /** Something in the story changed, or changed its size. */
  readonly changed: () => void;
  /** Nothing has for `STILL_MS` and `STILL_FRAMES` frames: a frame the browser has not drawn yet never counts as still. */
  readonly still: () => boolean;
  readonly stop: () => void;
}

/** Tells when the story has been still. Frames are counted only after a change, until there are enough. */
export function watchStillness(now: () => number = () => performance.now(), frame: (step: () => void) => number = (step) => requestAnimationFrame(step),
  cancel: (id: number) => void = (id) => cancelAnimationFrame(id)): Stillness {
  let changedAt = Number.NEGATIVE_INFINITY;
  let frames = STILL_FRAMES;
  let pending: number | undefined;
  const step = () => {
    pending = undefined;
    frames += 1;
    if (frames < STILL_FRAMES) pending = frame(step);
  };
  return {
    changed: () => {
      changedAt = now();
      frames = 0;
      if (pending === undefined) pending = frame(step);
    },
    still: () => frames >= STILL_FRAMES && now() - changedAt >= STILL_MS,
    stop: () => { if (pending !== undefined) cancel(pending); pending = undefined; }
  };
}
