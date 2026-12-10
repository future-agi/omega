import { describe, expect, it } from "vitest";

import { proposeEventTimeEnvelope } from "./event-envelope.js";

describe("proposeEventTimeEnvelope refuses an impossible or rolled-over anchor (RED2)", () => {
  it("refuses a non-leap 29 February stamp", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "2026-02-29T12:00:00Z")).toBeUndefined();
  });
  it("refuses a 30 February stamp", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "2026-02-30T12:00:00Z")).toBeUndefined();
  });
  it("refuses a 31 April stamp", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "2026-04-31T12:00:00Z")).toBeUndefined();
  });
  it("refuses a UTC 24:00 stamp", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "2026-03-02T24:00:00Z")).toBeUndefined();
  });
  it("refuses an offset 24:00 stamp", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "2026-03-02T24:00:00+02:00")).toBeUndefined();
  });
  it("CONTROL: a real leap day stamp still proposes", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "2024-02-29T12:00:00Z")?.validFrom).toBe("2024-02-28T00:00:00.000Z");
  });
  it("CONTROL: 23:59 is an ordinary stamp", () => {
    expect(proposeEventTimeEnvelope("I moved yesterday.", "2026-03-02T23:59:00Z")?.validFrom).toBe("2026-03-01T00:00:00.000Z");
  });
});
