import { describe, expect, it } from "vitest";
import { formatTracestate, limitTracestate, TRACESTATE_MAX_LENGTH, type TraceStateEntry } from "./tracestate.js";

const member = (key: string, length: number): TraceStateEntry => ({ key, value: "v".repeat(length) });

describe("limitTracestate keeps a propagated tracestate within 512 characters (W3C 3.3.1.5)", () => {
  it("returns a list that already fits unchanged", () => {
    const entries = [member("a", 10), member("b", 10)];
    expect(TRACESTATE_MAX_LENGTH).toBe(512);
    expect(limitTracestate(entries)).toEqual(entries);
  });

  it("drops members longer than 128 characters first, keeping the order of the rest", () => {
    const entries = [member("a", 100), member("big", 200), member("b", 100), member("huge", 250), member("c", 100)];
    const kept = limitTracestate(entries);
    expect(kept.map((entry) => entry.key)).toEqual(["a", "b", "c"]);
    expect(formatTracestate(kept).length).toBeLessThanOrEqual(512);
  });

  it("then drops members from the right until the header fits", () => {
    const entries = Array.from({ length: 32 }, (_, index) => member(`k${index}`, 100));
    const kept = limitTracestate(entries);
    expect(formatTracestate(kept).length).toBeLessThanOrEqual(512);
    expect(kept).toEqual(entries.slice(0, kept.length));
    expect(formatTracestate(entries.slice(0, kept.length + 1)).length).toBeGreaterThan(512);
  });
});
