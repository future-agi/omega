// [ ] Home End move along the selected turn's step rows (the step strip is gone, STUDIO-10X §12.3).
import { describe, expect, it } from "vitest";
import { movedStep } from "./StoryColumn.js";

describe("movedStep", () => {
  it("starts from the last row when none is selected, moves one row at a time and stops at the ends", () => {
    expect(movedStep(3, undefined, "previous")).toBe(2);
    expect(movedStep(3, undefined, "next")).toBe(2);
    expect(movedStep(3, 2, "previous")).toBe(1);
    expect(movedStep(3, 0, "previous")).toBe(0);
    expect(movedStep(3, 1, "next")).toBe(2);
    expect(movedStep(3, 2, "next")).toBe(2);
    expect(movedStep(3, 1, "first")).toBe(0);
    expect(movedStep(3, 0, "last")).toBe(2);
    expect(movedStep(0, undefined, "next")).toBeUndefined();
  });
});
