// @vitest-environment jsdom
// "See what changed" on a phone (grade r8, step 3): the comparison it opens grows the turn, and the story, following its
// end, scrolled the opened diff out of sight above, so the tap looked dead. A control in the story that opens a region
// (aria-controls, aria-expanded) holds the story where the reader acted, with the control in view.
import { afterEach, describe, expect, it, vi } from "vitest";
import { revealOpened } from "./reveal-opened.js";

const place = (element: Element, top: number, height: number) =>
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) });

function story(expanded: string) {
  const box = document.createElement("div");
  box.innerHTML = `<p><button type="button" aria-controls="diff" aria-expanded="${expanded}">See what changed</button></p><div id="diff"></div>`;
  document.body.append(box);
  return { box, button: box.querySelector("button")! };
}

afterEach(() => { document.body.innerHTML = ""; vi.restoreAllMocks(); });

describe("a control that opens a region in the story", () => {
  it("brings the control back near the top when following moved it out of sight above", () => {
    const { box, button } = story("true");
    box.scrollTop = 0;
    Object.defineProperty(box, "scrollTop", { value: 900, configurable: true });
    place(box, 100, 600);
    place(button, -300, 20);
    const holdAt = vi.fn();
    revealOpened(box, button, holdAt, (run) => run());
    // The button sits 400 px above the box's top: 900 - 400 - 16 room.
    expect(holdAt).toHaveBeenCalledWith(484);
  });

  it("stops following where the story is when the control is still in view", () => {
    const { box, button } = story("true");
    Object.defineProperty(box, "scrollTop", { value: 900, configurable: true });
    place(box, 100, 600);
    place(button, 300, 20);
    const holdAt = vi.fn();
    revealOpened(box, button, holdAt, (run) => run());
    expect(holdAt).toHaveBeenCalledWith(900);
  });

  it("does nothing for a control that closed its region, or a plain button", () => {
    const { box, button } = story("false");
    const holdAt = vi.fn();
    revealOpened(box, button, holdAt, (run) => run());
    const plain = document.createElement("button");
    box.append(plain);
    revealOpened(box, plain, holdAt, (run) => run());
    expect(holdAt).not.toHaveBeenCalled();
  });
});
