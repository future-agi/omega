// Calm rule 15 on the map: a label cut by CSS (one line with an ellipsis, a name clamped to two lines) is measured as
// cut, so its whole text becomes its title; text that fits is not.
import { describe, expect, it } from "vitest";
import { isCut } from "./cut-title.js";

const box = (scrollWidth: number, clientWidth: number, scrollHeight = 18, clientHeight = 18) => ({ scrollWidth, clientWidth, scrollHeight, clientHeight });

describe("a cut label", () => {
  it("is cut when its text runs past its box, sideways (one line) or downwards (a clamped name)", () => {
    expect(isCut(box(260, 214))).toBe(true);
    expect(isCut(box(214, 214, 54, 36))).toBe(true);
  });

  it("is not cut when it fits, to the pixel a browser rounds to", () => {
    expect(isCut(box(214, 214))).toBe(false);
    expect(isCut(box(215, 214, 37, 36))).toBe(false);
  });
});
