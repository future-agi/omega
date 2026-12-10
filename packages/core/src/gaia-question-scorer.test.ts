import { describe, expect, it } from "vitest";
import { GAIA_QUESTION_SCORER_ID, gaiaQuestionMatches, gaiaQuestionScorer, heldOutGate } from "./index.js";

describe("gaiaQuestionMatches (a port of GAIA's question_scorer)", () => {
  it("compares a numeric gold as a number, ignoring $, % and thousands commas", () => {
    expect(gaiaQuestionMatches("1,000", "1000")).toBe(true);
    expect(gaiaQuestionMatches("$1,000", "1000")).toBe(true);
    expect(gaiaQuestionMatches("17%", "17")).toBe(true);
    expect(gaiaQuestionMatches("1000.0", "1000")).toBe(true);
    expect(gaiaQuestionMatches("1001", "1000")).toBe(false);
    expect(gaiaQuestionMatches("about a thousand", "1000")).toBe(false);
  });

  it("splits a gold with commas or semicolons into a list and compares element by element", () => {
    expect(gaiaQuestionMatches("a,b,c", "a, b, c")).toBe(true);
    expect(gaiaQuestionMatches("a; b; c", "a, b, c")).toBe(true);
    expect(gaiaQuestionMatches("1.0; 2", "1, 2")).toBe(true);
    expect(gaiaQuestionMatches("a, b", "a, b, c")).toBe(false);
    // List elements keep their punctuation; only whitespace and case are normalized.
    expect(gaiaQuestionMatches("St. Louis, Paris", "St Louis, Paris")).toBe(false);
  });

  it("compares a plain string with whitespace, case and punctuation removed", () => {
    expect(gaiaQuestionMatches("The Beatles!", "the beatles")).toBe(true);
    expect(gaiaQuestionMatches("  Right ", "right")).toBe(true);
    expect(gaiaQuestionMatches("Saint Petersburg", "St. Petersburg")).toBe(false);
  });

  it("does not treat an empty gold as the number 0", () => {
    expect(gaiaQuestionMatches("0", "")).toBe(false);
    expect(gaiaQuestionMatches("", "")).toBe(true);
  });
});

describe("gaiaQuestionScorer", () => {
  it("is a held-out scorer whose evidence names the scorer", async () => {
    const gate = heldOutGate<string>({ outputOf: (s) => s, source: () => ({ kind: "answer", gold: "1000" }), scorer: gaiaQuestionScorer() });
    const outcome = await gate("1,000");
    expect(outcome.proven).toBe(true);
    expect(outcome.evidence).toContain(GAIA_QUESTION_SCORER_ID);
  });

  it("refuses a reward reference", () => {
    expect(gaiaQuestionScorer()("x", { kind: "reward", reward: 1 }).pass).toBe(false);
  });
});
