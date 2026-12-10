import { describe, expect, it } from "vitest";

import { proposeEventTimeEnvelope } from "./event-envelope.js";

const RECORDED_AT = "2026-11-20T12:00:00.000Z";

describe("proposeEventTimeEnvelope costs linear time in the text length", () => {
  it("a day word repeated 20000 times completes within a generous bound and proposes the one-occurrence envelope", () => {
    const one = proposeEventTimeEnvelope("yesterday ", RECORDED_AT);
    expect(one?.validFrom).toBe("2026-11-19T00:00:00.000Z");
    const text = "yesterday ".repeat(20000);
    const started = performance.now();
    const many = proposeEventTimeEnvelope(text, RECORDED_AT);
    const elapsed = performance.now() - started;
    expect(many).toEqual(one);
    expect(elapsed).toBeLessThan(500);
  });

  it("CONTROL: a modifier before one of many occurrences still abstains", () => {
    expect(proposeEventTimeEnvelope(`${"yesterday ".repeat(50)}and before yesterday I slept.`, RECORDED_AT)).toBeUndefined();
  });

  it("CONTROL: a modifier after an occurrence still abstains", () => {
    expect(proposeEventTimeEnvelope(`${"yesterday ".repeat(50)}yesterday plus 2 days`, RECORDED_AT)).toBeUndefined();
  });

  it("CONTROL: a modifier with wide spacing before the phrase still abstains", () => {
    expect(proposeEventTimeEnvelope(`I moved after${" ".repeat(30)}yesterday.`, RECORDED_AT)).toBeUndefined();
  });
});
