// Whose scroll moved the story (reader-input.ts): only the reader's stops it following. A scroll is the reader's when they
// just did something that scrolls; while the story changes, nothing else is (verify6 saw "↓ 1 new step" in WebKit with
// nobody scrolling, 3 of 6 runs, when that was judged from sizes alone); once it has been still, a move no change of size
// explains is theirs too (assistive technology, a find in the page). The places are moves recorded in s1-u2-fix6's
// probes, in Chromium, Firefox and WebKit.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { READER_HOLD_MS, readersScroll, scrollsKey, STILL_FRAMES, STILL_MS, watchReaderInput, watchStillness, type StoryPlace } from "./reader-input.js";

const at = (top: number, height: number, view: number): StoryPlace => ({ top, height, view });

describe("readersScroll", () => {
  it("while the story changes, a move with no input of the reader's is never theirs, however far it went", () => {
    // A clamp as a decided card folds to its line, the composer growing; the scroll anchoring of an answer growing; a jump
    // no size change explains (verify6's WebKit pill): all the page's.
    expect(readersScroll({ active: false, still: false, was: at(911, 1435, 455), now: at(646, 1099, 301), moved: undefined })).toBe(false);
    expect(readersScroll({ active: false, still: false, was: at(721, 1022, 301), now: at(764, 1181, 301), moved: undefined })).toBe(false);
    expect(readersScroll({ active: false, still: false, was: at(527, 940, 413), now: at(0, 940, 413), moved: undefined })).toBe(false);
  });

  it("is the reader's when they just scrolled and it moved; never the story's own move, nor a scroll that did not move", () => {
    expect(readersScroll({ active: true, still: false, was: at(900, 1300, 400), now: at(800, 1320, 400), moved: undefined })).toBe(true);
    expect(readersScroll({ active: true, still: false, was: at(400, 900, 500), now: at(120, 900, 500), moved: 400 })).toBe(true);
    expect(readersScroll({ active: true, still: true, was: at(0, 711, 697), now: at(14, 711, 502), moved: 14 })).toBe(false);
    expect(readersScroll({ active: true, still: true, was: at(644, 1099, 455), now: at(644, 1099, 301), moved: undefined })).toBe(false);
  });

  it("once the story is still, a move no change of size explains is the reader's with no input the page saw (assistive technology)", () => {
    expect(readersScroll({ active: false, still: true, was: at(527, 940, 413), now: at(0, 940, 413), moved: undefined })).toBe(true);
    // A clamp is not, still or not: the story got shorter by at least as much.
    expect(readersScroll({ active: false, still: true, was: at(911, 1435, 455), now: at(646, 1099, 301), moved: undefined })).toBe(false);
  });

  it("before the story first looked, only an input of the reader's makes a scroll theirs", () => {
    expect(readersScroll({ active: false, still: true, was: undefined, now: at(0, 900, 500), moved: undefined })).toBe(false);
    expect(readersScroll({ active: true, still: false, was: undefined, now: at(0, 900, 500), moved: undefined })).toBe(true);
  });
});

describe("watchStillness", () => {
  it("is still only after STILL_MS and STILL_FRAMES drawn frames since the last change; a change starts it again", () => {
    let clock = 0;
    const queued: Array<() => void> = [];
    const still = watchStillness(() => clock, (step) => queued.push(step), () => undefined);
    expect(still.still()).toBe(true);
    still.changed();
    clock = STILL_MS;
    expect(still.still(), "no frame drawn since").toBe(false);
    for (let frame = 0; frame < STILL_FRAMES; frame += 1) queued.shift()!();
    expect(still.still()).toBe(true);
    still.changed();
    for (let frame = 0; frame < STILL_FRAMES; frame += 1) queued.shift()!();
    expect(still.still(), "frames drawn, but not long enough").toBe(false);
    clock = 2 * STILL_MS;
    expect(still.still()).toBe(true);
    expect(queued).toEqual([]);
  });
});

describe("scrollsKey", () => {
  const field = { closest: (selector: string) => (selector.includes("textarea") ? {} : null) } as unknown as EventTarget;
  const card = { closest: () => null } as unknown as EventTarget;
  it("counts the keys that scroll outside a text field, and Tab anywhere (focus moves into view)", () => {
    for (const key of ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]) expect(scrollsKey(key, card)).toBe(true);
    expect(scrollsKey("PageUp", field)).toBe(false);
    expect(scrollsKey(" ", field)).toBe(false);
    expect(scrollsKey("Tab", field)).toBe(true);
  });

  it("never counts a key that does not scroll: a, r, Escape, Enter, a typed letter", () => {
    for (const key of ["a", "r", "Escape", "Enter", "d", "w"]) expect(scrollsKey(key, card)).toBe(false);
  });
});

describe("watchReaderInput", () => {
  let clock = 0;
  const host = globalThis as unknown as { window: EventTarget | undefined };
  const had = host.window;
  beforeEach(() => { clock = 0; host.window = new EventTarget(); });
  afterEach(() => { host.window = had; });
  const event = (type: string, extra: Record<string, unknown> = {}) => Object.assign(new Event(type), extra);

  it("is active after a wheel or a touch on the story, for a short hold, then not", () => {
    const box = new EventTarget() as unknown as HTMLElement;
    const input = watchReaderInput(box, () => clock);
    expect(input.active()).toBe(false);
    box.dispatchEvent(event("wheel"));
    clock = READER_HOLD_MS;
    expect(input.active()).toBe(true);
    clock = READER_HOLD_MS + 1;
    expect(input.active()).toBe(false);
    box.dispatchEvent(event("touchmove"));
    expect(input.active()).toBe(true);
    input.stop();
  });

  it("counts a press on the story's own scrollbar while it is held, but never a click on what the story shows", () => {
    const box = new EventTarget() as unknown as HTMLElement;
    const input = watchReaderInput(box, () => clock);
    const content = new EventTarget();
    // A click on a card's Approve inside the story: the event's target is the button, not the box.
    box.dispatchEvent(Object.defineProperty(event("pointerdown", { button: 2 }), "target", { value: content }));
    expect(input.pressing()).toBe(false);
    box.dispatchEvent(Object.defineProperty(event("pointerdown", { button: 0 }), "target", { value: content }));
    expect(input.active()).toBe(false);
    expect(input.pressing()).toBe(true);
    (host.window as EventTarget).dispatchEvent(event("blur"));
    expect(input.pressing()).toBe(false);
    box.dispatchEvent(Object.defineProperty(event("pointerdown", { button: 0 }), "target", { value: content }));
    expect(input.pressing()).toBe(true);
    (host.window as EventTarget).dispatchEvent(event("pointerup"));
    expect(input.pressing()).toBe(false);
    box.dispatchEvent(event("pointerdown", { button: 0 }));
    expect(input.pressing()).toBe(true);
    clock = 10 * READER_HOLD_MS;
    expect(input.active()).toBe(true);
    (host.window as EventTarget).dispatchEvent(event("pointerup"));
    expect(input.pressing()).toBe(false);
    clock += READER_HOLD_MS + 1;
    expect(input.active()).toBe(false);
    input.stop();
  });

  it("counts a scroll key pressed anywhere on the page, and stops listening when stopped", () => {
    const box = new EventTarget() as unknown as HTMLElement;
    const input = watchReaderInput(box, () => clock);
    (host.window as EventTarget).dispatchEvent(event("keydown", { key: "Escape" }));
    expect(input.active()).toBe(false);
    (host.window as EventTarget).dispatchEvent(event("keydown", { key: "PageUp" }));
    expect(input.active()).toBe(true);
    input.stop();
    clock = 5 * READER_HOLD_MS;
    box.dispatchEvent(event("wheel"));
    expect(input.active()).toBe(false);
  });
});
