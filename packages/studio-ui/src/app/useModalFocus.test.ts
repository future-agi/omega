// A modal sheet's Tab order (useModalFocus): Tab and Shift+Tab reach every stop inside the sheet, in order, going round
// at either end, and focus outside the sheet comes back in. The sheet moves focus itself, so a browser whose own Tab
// skips buttons (Safari without full keyboard access) still reaches them and never leaves the sheet.
import { describe, expect, it } from "vitest";
import { tabStops, tabTarget } from "./useModalFocus.js";

describe("Tab inside a modal sheet", () => {
  const stops = ["key", "cancel", "continue"];

  it("moves to the next stop, or the previous one with Shift", () => {
    expect(tabTarget(stops, "key", false)).toBe("cancel");
    expect(tabTarget(stops, "cancel", false)).toBe("continue");
    expect(tabTarget(stops, "continue", true)).toBe("cancel");
  });

  it("goes round at either end", () => {
    expect(tabTarget(stops, "continue", false)).toBe("key");
    expect(tabTarget(stops, "key", true)).toBe("continue");
    expect(tabTarget(["only"], "only", false)).toBe("only");
  });

  it("brings focus that is outside the sheet back in, at the end Tab is heading for, and does nothing in a sheet with no stop", () => {
    expect(tabTarget(stops, "page-behind", false)).toBe("key");
    expect(tabTarget(stops, null, true)).toBe("continue");
    expect(tabTarget([], "key", false)).toBeUndefined();
  });
});

describe("a modal sheet's Tab stops", () => {
  /** A minimal stand-in for elements in document order (the queried list is all tabStops reads). */
  const element = (tag: string, extra: Record<string, unknown> = {}) => ({
    tagName: tag.toUpperCase(), type: "", name: "", checked: false, matches: () => false, closest: () => null, getClientRects: () => [{}], ...extra
  });

  it("take a radio group as one stop, its checked radio (or its first), as the browser does", () => {
    const first = element("input", { type: "radio", name: "way" });
    const second = element("input", { type: "radio", name: "way", checked: true });
    const third = element("input", { type: "radio", name: "way" });
    const key = element("input", { type: "password" });
    const button = element("button");
    const root = { querySelectorAll: () => [first, second, third, key, button] } as unknown as ParentNode;
    expect(tabStops(root)).toEqual([second, key, button]);
    second.checked = false;
    expect(tabStops(root)).toEqual([first, key, button]);
  });
});
