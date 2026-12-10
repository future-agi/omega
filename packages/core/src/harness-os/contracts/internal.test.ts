import { describe, expect, it } from "vitest";

import {
  cleanObject,
  finitePositiveNumber,
  isJsonObject,
  optionalText,
  requireExactString,
  requireOneOf,
  requireString,
  requiredText,
  uniqueRequiredStrings,
  uniqueStrings
} from "./internal.js";

type Issues = Array<{ path: string; message: string }>;

describe("contract normalizers", () => {
  it("finitePositiveNumber passes undefined through, accepts zero, refuses negative / NaN / Infinity naming the field", () => {
    expect(finitePositiveNumber(undefined, "f")).toBeUndefined();
    expect(finitePositiveNumber(0, "f")).toBe(0);
    expect(finitePositiveNumber(2.5, "f")).toBe(2.5);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => finitePositiveNumber(bad, "budget.maxCostUsd")).toThrow("budget.maxCostUsd must be a non-negative finite number.");
    }
  });

  it("requiredText trims, and refuses undefined, empty and whitespace", () => {
    expect(requiredText("  x ", "f")).toBe("x");
    for (const bad of [undefined, "", "   \n\t"]) expect(() => requiredText(bad, "name")).toThrow("name is required.");
  });

  it("optionalText trims and turns blank into undefined", () => {
    expect(optionalText(" a ")).toBe("a");
    expect(optionalText("  ")).toBeUndefined();
    expect(optionalText(undefined)).toBeUndefined();
  });

  it("uniqueStrings trims, dedupes keeping first-seen order, and returns undefined when nothing is left", () => {
    expect(uniqueStrings([" b", "a", "b ", "", "  "])).toEqual(["b", "a"]);
    expect(uniqueStrings(["", " "])).toBeUndefined();
    expect(uniqueStrings([])).toBeUndefined();
    expect(uniqueStrings(undefined)).toBeUndefined();
  });

  it("uniqueRequiredStrings does the same but returns an empty array instead of undefined", () => {
    expect(uniqueRequiredStrings([" a", "a", "b"])).toEqual(["a", "b"]);
    expect(uniqueRequiredStrings(["", " "])).toEqual([]);
  });

  it("cleanObject drops only undefined (null, 0, '' and false survive)", () => {
    expect(cleanObject({ a: undefined, b: null, c: 0, d: "", e: false, f: 1 })).toEqual({ b: null, c: 0, d: "", e: false, f: 1 });
    expect("a" in cleanObject({ a: undefined })).toBe(false);
  });

  it("isJsonObject accepts plain objects only", () => {
    expect(isJsonObject({})).toBe(true);
    for (const bad of [null, [], "s", 1, undefined, () => 1]) expect(isJsonObject(bad)).toBe(false);
  });
});

describe("structural validators append issues instead of throwing", () => {
  it("requireString flags non-strings, empty and whitespace at the given path", () => {
    const issues: Issues = [];
    requireString("ok", "a", issues);
    requireString("  ", "b", issues);
    requireString(5, "c", issues);
    requireString(undefined, "d", issues);
    expect(issues.map((i) => i.path)).toEqual(["b", "c", "d"]);
    expect(issues[0]!.message).toBe("Expected a non-empty string.");
  });

  it("requireExactString reports a mismatch once, a blank once (not twice), and a non-string once", () => {
    const issues: Issues = [];
    requireExactString("proto/v1", "proto/v1", "p", issues);
    expect(issues).toEqual([]);
    requireExactString("proto/v2", "proto/v1", "p", issues);
    expect(issues).toEqual([{ path: "p", message: "Expected proto/v1." }]);
    const blank: Issues = [];
    requireExactString("", "proto/v1", "p", blank);
    expect(blank).toHaveLength(1);
    const nonString: Issues = [];
    requireExactString(3, "proto/v1", "p", nonString);
    expect(nonString).toHaveLength(1);
  });

  it("requireOneOf lists the allowed values and rejects non-members and non-strings", () => {
    const issues: Issues = [];
    requireOneOf("a", ["a", "b"], "x", issues);
    expect(issues).toEqual([]);
    requireOneOf("c", ["a", "b"], "x", issues);
    requireOneOf(1, ["a", "b"], "y", issues);
    expect(issues).toEqual([
      { path: "x", message: "Expected one of: a, b." },
      { path: "y", message: "Expected one of: a, b." }
    ]);
  });
});
