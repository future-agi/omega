import { describe, expect, it } from "vitest";

import { proposeEventTimeEnvelope } from "./event-envelope.js";
import { readBitemporalEnvelope, withBitemporalEnvelope } from "./envelope.js";

const RECORDED_AT = "2026-03-02T12:34:56.000Z";

describe("proposeEventTimeEnvelope", () => {
  it("proposes an asserted day envelope that round-trips through metadata", () => {
    const envelope = proposeEventTimeEnvelope("I moved yesterday.", RECORDED_AT);
    expect(envelope).toEqual({
      protocol: "omega-memory-temporal/v1",
      validFrom: "2026-03-01T00:00:00.000Z",
      recordedAt: RECORDED_AT,
      coverage: "asserted"
    });
    if (envelope === undefined) {
      throw new Error("Expected a proposed envelope");
    }
    const original = { other: "kept" };
    const metadata = withBitemporalEnvelope(original, envelope);
    expect(metadata.other).toBe("kept");
    expect(original).toEqual({ other: "kept" });
    expect(readBitemporalEnvelope(metadata)).toEqual(envelope);
  });

  it("resolves a numbered day phrase across a month boundary", () => {
    expect(proposeEventTimeEnvelope("I moved two days ago.", RECORDED_AT)?.validFrom)
      .toBe("2026-02-28T00:00:00.000Z");
  });

  it("preserves a resolved leap day", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "2024-03-01T12:00:00Z")?.validFrom)
      .toBe("2024-02-29T00:00:00.000Z");
  });

  it("normalizes recordedAt without changing the resolver's calendar anchor", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "2026-03-02T00:30:00+02:00"))
      .toEqual({
        protocol: "omega-memory-temporal/v1",
        validFrom: "2026-03-01T00:00:00.000Z",
        recordedAt: "2026-03-01T22:30:00.000Z",
        coverage: "asserted"
      });
  });

  it("returns undefined for last year", () => {
    expect(proposeEventTimeEnvelope("I moved last year.", RECORDED_AT)).toBeUndefined();
  });

  it("returns undefined for last month", () => {
    expect(proposeEventTimeEnvelope("I moved last month.", RECORDED_AT)).toBeUndefined();
  });

  it("returns undefined for last week", () => {
    expect(proposeEventTimeEnvelope("I moved last week.", RECORDED_AT)).toBeUndefined();
  });

  it("returns undefined for two distinct day phrases", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday and unpacked two days ago.", RECORDED_AT))
      .toBeUndefined();
  });

  it("returns undefined for a day phrase mixed with a coarser phrase", () => {
    expect(proposeEventTimeEnvelope("I moved last year and unpacked yesterday.", RECORDED_AT))
      .toBeUndefined();
  });

  it("returns undefined when there is no resolved phrase", () => {
    expect(proposeEventTimeEnvelope("I like this apartment.", RECORDED_AT)).toBeUndefined();
  });

  it("returns undefined for an unparseable recording stamp", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "not-a-timestamp")).toBeUndefined();
  });

  it("returns undefined when the stamp has a date prefix but an invalid clock", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "2026-03-02T99:00:00Z"))
      .toBeUndefined();
  });

  it("returns undefined for an empty recording stamp", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "")).toBeUndefined();
  });

  it("returns undefined for empty text", () => {
    expect(proposeEventTimeEnvelope("", RECORDED_AT)).toBeUndefined();
  });

  it("returns undefined when validFrom would follow recordedAt", () => {
    expect(proposeEventTimeEnvelope("I will move tomorrow.", RECORDED_AT)).toBeUndefined();
  });

  it("allows validFrom equal to the normalized recording instant", () => {
    expect(proposeEventTimeEnvelope("I will move tomorrow.", "2026-03-01T23:00:00-01:00"))
      .toEqual({
        protocol: "omega-memory-temporal/v1",
        validFrom: "2026-03-02T00:00:00.000Z",
        recordedAt: "2026-03-02T00:00:00.000Z",
        coverage: "asserted"
      });
  });

  it("returns undefined for a duration resolution that is not a bare calendar date", () => {
    expect(proposeEventTimeEnvelope("I have lived here for two days now.", RECORDED_AT))
      .toBeUndefined();
  });

  it("does not throw for huge or odd strings", () => {
    const odd = "\u0000\ud800[]".repeat(65_536);
    expect(() => proposeEventTimeEnvelope(odd, RECORDED_AT)).not.toThrow();
    expect(proposeEventTimeEnvelope(odd, RECORDED_AT)).toBeUndefined();
    expect(() => proposeEventTimeEnvelope("I moved yesterday.", odd)).not.toThrow();
    expect(proposeEventTimeEnvelope("I moved yesterday.", odd)).toBeUndefined();
  });
});
