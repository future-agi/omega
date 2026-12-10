import { afterEach, describe, expect, it, vi } from "vitest";
import { menuRoom } from "./TurnMenu.js";

function rect(top: number, bottom: number): DOMRect {
  return { top, bottom, left: 0, right: 32, x: 0, y: top, width: 32, height: bottom - top, toJSON: () => ({ top, bottom }) };
}
function button(top: number, bottom: number, story: { top: number; bottom: number } | null): HTMLElement {
  const pane: Pick<Element, "getBoundingClientRect"> | null = story === null ? null : {
    getBoundingClientRect: () => rect(story.top, story.bottom)
  };
  // Node-only geometry fixture: only the DOM methods read by menuRoom are implemented.
  const geometry: Pick<HTMLElement, "getBoundingClientRect" | "closest"> = {
    getBoundingClientRect: () => rect(top, bottom),
    closest: vi.fn<HTMLElement["closest"]>().mockReturnValue(pane as Element | null)
  };
  return geometry as HTMLElement;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("turn menu room", () => {
  it("fits an upward menu between the story's top and the button, so it never runs under the header", () => {
    expect(menuRoom(button(500, 532, { top: 64, bottom: 760 }), true)).toBe(500 - 64 - 8);
  });

  it("fits a downward menu between the button and the story's bottom, so it never runs under the composer", () => {
    expect(menuRoom(button(100, 132, { top: 64, bottom: 760 }), false)).toBe(760 - 132 - 8);
  });

  it.each([
    { direction: "upward", up: true, top: 160, bottom: 192, room: 52 },
    { direction: "downward", up: false, top: 120, bottom: 152, room: 80 }
  ])("uses the actual $direction room in a short pane, not a 120px minimum", ({ up, top, bottom, room }) => {
    expect(menuRoom(button(top, bottom, { top: 100, bottom: 240 }), up)).toBe(room);
  });

  it.each([true, false])("returns zero when only the menu gap fits (up=%s)", (up) => {
    expect(menuRoom(button(108, 140, { top: 100, bottom: 148 }), up)).toBe(0);
  });

  it.each([true, false])("clamps negative room to zero rather than inventing a minimum (up=%s)", (up) => {
    expect(menuRoom(button(70, 102, { top: 64, bottom: 108 }), up)).toBe(0);
  });

  it.each([
    { up: true, top: 160.75, bottom: 192.75, room: 52 },
    { up: false, top: 120.25, bottom: 152.25, room: 79 }
  ])("rounds fractional room down so the menu stays inside the pane (up=$up)", ({ up, top, bottom, room }) => {
    expect(menuRoom(button(top, bottom, { top: 100, bottom: 240 }), up)).toBe(room);
  });

  it("uses viewport bounds when the button has no story ancestor", () => {
    vi.stubGlobal("window", { innerHeight: 100 } satisfies Pick<Window, "innerHeight">);
    expect(menuRoom(button(60, 92, null), true)).toBe(52);
    expect(menuRoom(button(8, 40, null), false)).toBe(52);
  });

  it.each([true, false])("is undefined without a button (up=%s)", (up) => {
    expect(menuRoom(null, up)).toBeUndefined();
  });
});
