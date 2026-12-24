import { describe, expect, it } from "vitest";
import { laidOutOnScreen } from "./hardware-cursor.js";

type Laid = Parameters<typeof laidOutOnScreen>[0];
const box = (top: number, height: number, parentNode?: Laid): Laid => ({
  yogaNode: {
    getComputedLeft: () => 0,
    getComputedTop: () => top,
    getComputedHeight: () => height,
  },
  ...(parentNode === undefined ? {} : { parentNode }),
});

describe("laidOutOnScreen", () => {
  it("is false below the edge of a full screen, which cuts off what does not fit", () => {
    const screen = box(0, 10);
    expect(laidOutOnScreen(box(8, 2, screen), 10)).toBe(true);
    expect(laidOutOnScreen(box(9, 2, screen), 10)).toBe(false); // its last row is cut
    expect(laidOutOnScreen(box(2, 1, box(10, 3, screen)), 10)).toBe(false);
  });

  it("is false above the window when the output is longer: the terminal shows its end", () => {
    const output = box(0, 30);
    expect(laidOutOnScreen(box(21, 2, output), 10)).toBe(true);
    expect(laidOutOnScreen(box(20, 2, output), 10)).toBe(false);
  });

  it("is false without a layout, and true when the height of the window is not known", () => {
    expect(laidOutOnScreen(undefined, 10)).toBe(false);
    expect(laidOutOnScreen(undefined, undefined)).toBe(true);
  });
});
