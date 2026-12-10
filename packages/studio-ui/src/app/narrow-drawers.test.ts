// Below 1280 px the run record and Timing open where there is room (STUDIO-10X §6.3 widths; carried finding S1-r9: they
// were not offered at all below 1280): a 480 px sheet beside the story from 1024 px, the map's place narrower.
import { describe, expect, it } from "vitest";
import { mapFocusTarget, sheetShown } from "./narrow-drawers.js";

// RED: the map transition must distinguish a drawer from an ordinary Map opening.
describe("narrow map transition focus", () => {
  const opening = { wide: false, segmented: false, mapOpen: true, wasOpen: false, open: false, nodeSelected: false };

  it("gives any drawer or Timing the first focus instead of the map's way back", () => {
    expect(mapFocusTarget({ ...opening, open: true })).toBe("drawer");
    expect(mapFocusTarget(opening)).toBe("back");
  });

  it("keeps the existing return to Map and the selected-step exception", () => {
    expect(mapFocusTarget({ ...opening, mapOpen: false, wasOpen: true })).toBe("opener");
    expect(mapFocusTarget({ ...opening, mapOpen: false, wasOpen: true, nodeSelected: true })).toBeUndefined();
    expect(mapFocusTarget({ ...opening, open: true, nodeSelected: true })).toBe("drawer");
  });

  it("never redirects focus without a map transition or at sheet/two-column widths", () => {
    expect(mapFocusTarget({ ...opening, open: true, wasOpen: true })).toBeUndefined();
    expect(mapFocusTarget({ ...opening, open: true, mapOpen: false })).toBeUndefined();
    expect(mapFocusTarget({ ...opening, open: true, segmented: true })).toBeUndefined();
    expect(mapFocusTarget({ ...opening, open: true, wide: true })).toBeUndefined();
  });
});

describe("where the run record and Timing open", () => {
  it("as a sheet beside the story only from 1024 to 1279 px, with the story shown and one of them open", () => {
    expect(sheetShown({ wide: false, segmented: true, mapOpen: false, open: true })).toBe(true);
    expect(sheetShown({ wide: false, segmented: true, mapOpen: false, open: false })).toBe(false);
  });

  it("never at 1280 px and wider (they are the map's), with the map chosen (they take its place), or below 1024 px", () => {
    expect(sheetShown({ wide: true, segmented: true, mapOpen: false, open: true })).toBe(false);
    expect(sheetShown({ wide: false, segmented: true, mapOpen: true, open: true })).toBe(false);
    expect(sheetShown({ wide: false, segmented: false, mapOpen: false, open: true })).toBe(false);
  });
});
