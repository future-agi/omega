// The Prefer tokens a caller sent stay when the client adds respond-early: comma-joined, without duplicates.
import { describe, expect, it } from "vitest";
import { withRespondEarly } from "./prefer.js";

describe("withRespondEarly", () => {
  it.each([
    [null, "respond-early"],
    ["", "respond-early"],
    ["return=minimal", "return=minimal, respond-early"],
    ["respond-early", "respond-early"],
    ["Respond-Early", "Respond-Early"],
    ["return=minimal, respond-early", "return=minimal, respond-early"],
    ["wait=5,return=minimal", "wait=5, return=minimal, respond-early"],
    ["respond-async", "respond-async, respond-early"]
  ])("merges %j into %j", (given, merged) => {
    expect(withRespondEarly(given)).toBe(merged);
  });
});
