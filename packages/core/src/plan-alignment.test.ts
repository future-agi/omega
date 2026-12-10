import { describe, it, expect } from "vitest";
import {
  alignPlan,
  buildGapFeedbackPrompt,
  createKeywordOverlapMatcher,
  defaultRequirementMatch,
  OMEGA_PLAN_ALIGNMENT_PROTOCOL,
  type RequirementMatch,
} from "./plan-alignment.js";

describe("alignPlan — does the plan cover every understood requirement?", () => {
  it("finds the gap when a requirement has no matching step", () => {
    const result = alignPlan({
      requirements: [
        "parse the input csv file",
        "write results to output json",
        "handle malformed rows gracefully", // no step shares these content words
      ],
      planSteps: [
        "parse the input csv file into records",
        "write the results to an output json document",
      ],
    });
    expect(result.covered).toEqual(["parse the input csv file", "write results to output json"]);
    expect(result.gaps).toEqual(["handle malformed rows gracefully"]);
  });

  it("computes coverageRatio correctly (covered / considered)", () => {
    const result = alignPlan({
      requirements: ["alpha bravo charlie", "delta echo foxtrot"], // one covered, one gap
      planSteps: ["alpha bravo charlie now"],
    });
    expect(result.covered).toEqual(["alpha bravo charlie"]);
    expect(result.gaps).toEqual(["delta echo foxtrot"]);
    expect(result.coverageRatio).toBeCloseTo(0.5, 10);
  });

  it("reports full coverage when every requirement is addressed", () => {
    const result = alignPlan({
      requirements: ["build the binary", "run the unit tests", "tag the release"],
      planSteps: ["build the binary now", "run the unit tests", "tag the release commit"],
    });
    expect(result.gaps).toEqual([]);
    expect(result.coverageRatio).toBe(1);
  });

  it("honours an injected custom matcher instead of the default heuristic", () => {
    // a matcher that only counts a step starting with "DONE:" as covering anything
    const onlyDone: RequirementMatch = (_req, step) => step.startsWith("DONE:");
    const result = alignPlan({
      requirements: ["requirement one", "requirement two"],
      planSteps: ["DONE: shipped requirement one", "todo: requirement two later"],
      match: onlyDone,
    });
    // both requirements share keywords with a step, but the custom matcher ignores keywords entirely:
    // ANY requirement is covered iff SOME step starts with DONE:. Here one step does ⇒ all covered.
    expect(result.gaps).toEqual([]);
    expect(result.coverageRatio).toBe(1);

    // and when NO step satisfies the custom matcher, everything is a gap
    const none = alignPlan({
      requirements: ["requirement one"],
      planSteps: ["todo: requirement one"],
      match: onlyDone,
    });
    expect(none.covered).toEqual([]);
    expect(none.gaps).toEqual(["requirement one"]);
    expect(none.coverageRatio).toBe(0);
  });

  it("treats empty requirements as vacuously fully covered (ratio 1, no gaps)", () => {
    const empty = alignPlan({ requirements: [], planSteps: ["some step"] });
    expect(empty.covered).toEqual([]);
    expect(empty.gaps).toEqual([]);
    expect(empty.coverageRatio).toBe(1);

    // blank/whitespace-only requirements are ignored too, not counted as gaps
    const blanks = alignPlan({ requirements: ["", "   "], planSteps: [] });
    expect(blanks.gaps).toEqual([]);
    expect(blanks.coverageRatio).toBe(1);
  });

  it("covered + gaps always partition the considered set", () => {
    const result = alignPlan({
      requirements: ["covered token here", "uncovered xyzzy plugh"],
      planSteps: ["covered token here exactly"],
    });
    expect(result.covered.length + result.gaps.length).toBe(2);
  });

  it("a shared stopword alone does not fake coverage", () => {
    // the only overlap is "the" (a stopword) ⇒ uncovered
    const result = alignPlan({
      requirements: ["compress the payload"],
      planSteps: ["validate the schema"],
    });
    expect(result.gaps).toEqual(["compress the payload"]);
  });
});

describe("createKeywordOverlapMatcher — tunable deterministic default", () => {
  it("the exported default matches when the step contains all the requirement keywords", () => {
    expect(defaultRequirementMatch("encode base64 payload", "encode the base64 payload now")).toBe(true);
    expect(defaultRequirementMatch("encode base64 payload", "totally unrelated work")).toBe(false);
  });

  it("a stricter threshold requires more overlap", () => {
    const strict = createKeywordOverlapMatcher({ minOverlap: 1 });
    // step shares 2 of 3 content tokens (encode, payload) ⇒ 0.67 < 1 ⇒ not covered under strict
    expect(strict("encode base64 payload", "encode the payload")).toBe(false);
    expect(strict("encode base64 payload", "encode base64 payload")).toBe(true);
  });

  it("a requirement with no content tokens is never auto-covered", () => {
    expect(defaultRequirementMatch("a an", "anything at all goes here")).toBe(false);
  });
});

describe("buildGapFeedbackPrompt — corrective instruction for the next solve", () => {
  it("lists every uncovered requirement", () => {
    const prompt = buildGapFeedbackPrompt(["handle malformed rows", "emit exit code zero"]);
    expect(prompt).toContain("handle malformed rows");
    expect(prompt).toContain("emit exit code zero");
    expect(prompt).toContain("1.");
    expect(prompt).toContain("2.");
    expect(prompt.toLowerCase()).toContain("stay-on-track");
  });

  it("returns an empty string when there are no gaps (append nothing)", () => {
    expect(buildGapFeedbackPrompt([])).toBe("");
  });

  it("feeds the alignPlan gaps directly", () => {
    const { gaps } = alignPlan({
      requirements: ["covered thing here", "missing zzz qqq feature"],
      planSteps: ["covered thing here done"],
    });
    const prompt = buildGapFeedbackPrompt(gaps);
    expect(prompt).toContain("missing zzz qqq feature");
    expect(prompt).not.toContain("covered thing here");
  });
});

describe("protocol", () => {
  it("exports a stable protocol id", () => {
    expect(OMEGA_PLAN_ALIGNMENT_PROTOCOL).toBe("omega-plan-alignment/v0");
  });
});
