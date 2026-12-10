import { describe, expect, it } from "vitest";
import { isRecord, own, ownOf, plural, shortId } from "../util/shared-guards.js";

describe("shared guards", () => {
  it("isRecord accepts plain objects only", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("x")).toBe(false);
    expect(isRecord(undefined)).toBe(false);
  });
  it("plural adds s unless the count is one", () => {
    expect(plural(1, "step")).toBe("1 step");
    expect(plural(0, "step")).toBe("0 steps");
    expect(plural(2, "step")).toBe("2 steps");
  });
  it("shortId drops the run prefix and keeps eight characters", () => {
    expect(shortId("workflow_run_abcdef123456")).toBe("abcdef12");
    expect(shortId("abc")).toBe("abc");
  });
  it("own reads an own key of an object or array and nothing else", () => {
    expect(own({ a: 1 }, "a")).toBe(1);
    expect(own({ a: 1 }, "b")).toBeUndefined();
    expect(own({}, "toString")).toBeUndefined();
    expect(own(["x"], "0")).toBe("x");
    expect(own(["x"], "length")).toBe(1);
    expect(own(null, "a")).toBeUndefined();
    expect(own("abc", "length")).toBeUndefined();
  });
  it("ownOf reads an own key of a typed object and not an inherited one", () => {
    const item: { readonly a?: number } = { a: 2 };
    expect(ownOf(item, "a")).toBe(2);
    expect(ownOf({} as { readonly toString?: unknown }, "toString")).toBeUndefined();
  });
});
