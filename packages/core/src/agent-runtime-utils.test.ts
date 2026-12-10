import { describe, expect, it } from "vitest";
import { deepClone, nextDelay, parseDuration, shouldRun } from "./agent-runtime-utils.js";

describe("agent-runtime-utils (society-forged, harvested, merged)", () => {
  it("nextDelay: exponential backoff capped, fail-soft", () => {
    expect(nextDelay(0, 100, 5000)).toBe(100);
    expect(nextDelay(3, 100, 5000)).toBe(800);
    expect(nextDelay(10, 100, 5000)).toBe(5000);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(nextDelay(NaN as any, 1, 2)).toBe(1); // NaN attempt -> attempt 0 -> baseMs*1
  });
  it("shouldRun: throttle gate", () => {
    expect(shouldRun(null, 5, 100)).toBe(true);
    expect(shouldRun(0, 50, 100)).toBe(false);
    expect(shouldRun(0, 100, 100)).toBe(true);
  });
  it("deepClone: cycle-safe structural copy, no shared refs", () => {
    const o: any = { a: [1, { b: 2 }] }; o.self = o; // circular
    const c = deepClone(o);
    expect(c.a).toEqual([1, { b: 2 }]);
    expect(c.a).not.toBe(o.a);
    expect(c.self).toBe(c); // cycle preserved, not infinite
    expect(deepClone(5)).toBe(5);
  });
  it("parseDuration: human duration -> ms, bad input -> 0", () => {
    expect(parseDuration("1h")).toBe(3600000);
    expect(parseDuration("1h30m")).toBe(5400000);
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("bad")).toBe(0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(parseDuration(42 as any)).toBe(0);
  });
});
