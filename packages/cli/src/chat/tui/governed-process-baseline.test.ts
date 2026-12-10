import { describe, expect, it } from "vitest";
import {
  compactGovernedProcessBaseline as compactBaseline,
  isAfterCompactedGovernedProcessBaseline as isAfterBaseline,
} from "./governed-process-baseline.js";

describe("compact governed process baseline", () => {
  it("excludes every baseline lifetime and same-tick births while admitting later Linux births", () => {
    const original = new Map([
      [1, "linux:100"],
      [2, "linux:250"],
      [3, "linux:150"],
    ]);
    const compact = compactBaseline(original);
    expect(compact).toEqual({
      linuxStartTicks: 250,
      psStartMs: -Infinity,
      unrecognized: false,
    });
    for (const lifetime of original.values()) {
      expect(isAfterBaseline(compact, lifetime)).toBe(false);
    }
    expect(isAfterBaseline(compact, "linux:250")).toBe(false);
    expect(isAfterBaseline(compact, "linux:251")).toBe(true);
    // The compact object must not retain or consult the original full-table map.
    original.set(4, "linux:500");
    expect(isAfterBaseline(compact, "linux:251")).toBe(true);
    const hasNoReferences = Object.values(compact).every(
      (value) => typeof value !== "object",
    );
    expect(hasNoReferences).toBe(true);
  });

  it("uses the same conservative boundary for Darwin launch times", () => {
    const baseline = "ps:Tue Oct 27 05:00:00 2026";
    const compact = compactBaseline(new Map([[1, baseline]]));
    expect(isAfterBaseline(compact, baseline)).toBe(false);
    const before = "ps:Tue Oct 27 04:59:59 2026";
    const after = "ps:Tue Oct 27 05:00:01 2026";
    expect(isAfterBaseline(compact, before)).toBe(false);
    expect(isAfterBaseline(compact, after)).toBe(true);
  });

  it("does not authorize unknown, unreadable or unsafe birth metadata", () => {
    const compact = compactBaseline(new Map([[1, "linux:100"]]));
    for (const lifetime of [
      undefined,
      "unknown",
      "linux:NaN",
      "linux:9007199254740992",
      "ps:invalid",
    ]) {
      expect(isAfterBaseline(compact, lifetime)).toBe(false);
    }
    const unknown = compactBaseline(new Map([[1, "unrecognized-birth"]]));
    expect(isAfterBaseline(unknown, "linux:101")).toBe(false);
  });

  it("has no historical exclusions for an empty original baseline", () => {
    const compact = compactBaseline(new Map());
    expect(isAfterBaseline(compact, "linux:1")).toBe(true);
    expect(isAfterBaseline(compact, undefined)).toBe(false);
  });
});
