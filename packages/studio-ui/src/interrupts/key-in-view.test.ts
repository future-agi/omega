// @vitest-environment jsdom
// Where a key presses its button: only in view, else the card is brought to it.
import { afterEach, expect, it } from "vitest";
import { bringIntoView, inView, keyPresses, mostlyInView } from "./key-in-view.js";

/** A card of the given height in a scroller of 200 px at the window's top; the parts by where they stand in the card. */
function card(parts: { readonly from: number; readonly button: number }, height = 600) {
  document.body.innerHTML =
    '<div id="box" style="overflow-y: auto"><div id="from"></div><button></button></div>';
  const box = document.querySelector<HTMLElement>("#box")!;
  const from = document.querySelector<HTMLElement>("#from")!;
  const button = document.querySelector<HTMLElement>("button")!;
  let top = 0;
  Object.defineProperties(box, {
    clientHeight: { value: 200 },
    scrollHeight: { value: height },
    scrollTop: {
      get: () => top,
      set: (to: number) => {
        top = Math.max(0, Math.min(to, height - 200));
      },
    },
  });
  const at = (element: HTMLElement, y: () => number, tall: number) => {
    element.getBoundingClientRect = () => ({ top: y(), bottom: y() + tall }) as DOMRect;
    element.getClientRects = () => [element.getBoundingClientRect()] as unknown as DOMRectList;
  };
  at(box, () => 0, 200);
  at(from, () => parts.from - top, 20);
  at(button, () => parts.button - top, 32);
  return { box, from, button };
}

afterEach(() => {
  document.body.innerHTML = "";
});

it("counts a button as in view only as a whole", () => {
  expect(inView(card({ from: 0, button: 100 }).button)).toBe(true);
  expect(inView(card({ from: 0, button: 180 }).button)).toBe(false);
  expect(inView(card({ from: 0, button: 400 }).button)).toBe(false);
});

it("brings the button into view and keeps the beginning above it where both fit", () => {
  const { box, from, button } = card({ from: 150, button: 290 });
  bringIntoView(button, from);
  expect(inView(button)).toBe(true);
  expect(inView(from)).toBe(true);
  expect(box.scrollTop).toBe(130);
});

it("brings the button alone where they do not both fit, from above and from below", () => {
  const { box, from, button } = card({ from: 50, button: 450 });
  bringIntoView(button, from);
  expect(inView(button)).toBe(true);
  expect(inView(from)).toBe(false);
  box.scrollTop = 400;
  button.getBoundingClientRect = () =>
    ({ top: 300 - box.scrollTop, bottom: 332 - box.scrollTop }) as DOMRect;
  bringIntoView(button, from);
  expect(inView(button)).toBe(true);
  expect(box.scrollTop).toBe(292);
});

it("takes the line in brief where not all fits, with more than half of the button where that does not fit whole", () => {
  const { box, from: brief, button } = card({ from: 380, button: 404 });
  const asked = document.createElement("p");
  asked.getBoundingClientRect = () => ({ top: 20 - box.scrollTop, bottom: 40 }) as DOMRect;
  asked.getClientRects = () => [asked.getBoundingClientRect()] as unknown as DOMRectList;
  expect(bringIntoView(button, asked, brief)).toBe(true);
  expect(inView(brief) && inView(button)).toBe(true);
  expect(bringIntoView(button, asked, brief), "again").toBe(false);
  // 44 px of room: the line (20), the space (4) and 20 of the button's 32.
  box.getBoundingClientRect = () => ({ top: 0, bottom: 44 }) as DOMRect;
  expect(bringIntoView(button, asked, brief)).toBe(true);
  expect(inView(brief)).toBe(true);
  expect([inView(button), mostlyInView(button)]).toEqual([false, true]);
  expect(bringIntoView(button, asked, brief), "again").toBe(false);
});

it("knows a button that is in view by more than half", () => {
  expect(mostlyInView(card({ from: 0, button: 180 }).button)).toBe(true);
  expect(mostlyInView(card({ from: 0, button: 186 }).button)).toBe(false);
});

it("presses nothing while the line is out of view, also where the button can come no further in", () => {
  // 40 px of room: the line (20), the space (4) and more than half of the button (17) do not fit, the button (32) does.
  const { box, from: brief, button } = card({ from: 380, button: 404 });
  box.getBoundingClientRect = () => ({ top: 0, bottom: 40 }) as DOMRect;
  expect(keyPresses(button, null, brief), "brings it").toBe(false);
  expect([inView(button), inView(brief)]).toEqual([true, false]);
  for (let press = 0; press < 5; press += 1) expect(keyPresses(button, null, brief)).toBe(false);
  // 30 px: the button does not fit whole, so the line stands there and nothing of the button.
  box.getBoundingClientRect = () => ({ top: 0, bottom: 30 }) as DOMRect;
  for (let press = 0; press < 5; press += 1) expect(keyPresses(button, null, brief)).toBe(false);
  expect(inView(brief)).toBe(true);
  expect(button.getBoundingClientRect().top).toBeGreaterThanOrEqual(30);
  // A line that is not shown (a wide window, another kind of question) asks for nothing.
  expect(keyPresses(card({ from: 0, button: 100 }).button, null, null)).toBe(true);
});

it("presses with the line in view and more than half of the button", () => {
  const { box, from: brief, button } = card({ from: 380, button: 404 });
  box.getBoundingClientRect = () => ({ top: 0, bottom: 44 }) as DOMRect;
  expect(keyPresses(button, null, brief)).toBe(false);
  expect([inView(brief), inView(button)]).toEqual([true, false]);
  expect(keyPresses(button, null, brief)).toBe(true);
});
