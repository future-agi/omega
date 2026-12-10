/**
 * Synthetic parity check of the LoCoMo scorer functions. It always runs, with or without the evaluation data files.
 *
 * Fixtures: every string below is invented for this file and is not derived from any evaluation data. Each expected
 * value is computed by hand from the scorer's rules (normalize_answer, set exact match, Porter-stemmed multiset token
 * F1, the multi-answer F1 and the category dispatch), with the arithmetic in a comment. The words are short invented
 * stems that the Porter stemmer leaves unchanged, so stemming does not enter the arithmetic.
 */
import { describe, expect, it } from "vitest";

import {
  exactMatchScore,
  multiAnswerF1,
  normalizeAnswer,
  scoreLocomoAnswer,
  tokenF1
} from "./harness-os-memory-eval.js";

describe("scorer parity on invented strings", () => {
  it("normalize_answer drops commas, articles (a, an, the, and), punctuation and case", () => {
    // "The Zorp, AND a Quib!" -> commas out -> lower "the zorp and a quib!" -> punctuation out -> articles to spaces.
    expect(normalizeAnswer("The Zorp, AND a Quib!")).toBe("zorp quib");
  });

  it("normalize_answer deletes a hyphen without inserting a space", () => {
    expect(normalizeAnswer("Mavt-Drel.")).toBe("mavtdrel");
  });

  it("normalize_answer collapses runs of whitespace", () => {
    expect(normalizeAnswer("  fonk \t  glim  ")).toBe("fonk glim");
  });

  it("exact match compares token sets: order, case, articles and repeats are ignored", () => {
    expect(exactMatchScore("glim fonk", "Fonk, the glim")).toBe(1);
    expect(exactMatchScore("fonk fonk glim", "glim fonk")).toBe(1);
  });

  it("exact match is 0 when one side has an extra token", () => {
    expect(exactMatchScore("fonk glim", "fonk glim zorp")).toBe(0);
  });

  it("token F1 on a partial overlap", () => {
    // prediction {zorp quib mavt}, gold {zorp quib drel fonk}: 2 tokens in common.
    // precision 2/3, recall 2/4 = 1/2, F1 = 2 * (2/3) * (1/2) / (2/3 + 1/2) = (2/3) / (7/6) = 4/7.
    expect(tokenF1("zorp quib mavt", "zorp quib drel fonk")).toBeCloseTo(4 / 7, 12);
  });

  it("token F1 counts a repeated token as many times as both sides hold it", () => {
    // prediction zorp x2, quib x1; gold zorp x1, quib x2: overlap min(2,1) + min(1,2) = 2.
    // precision 2/3, recall 2/3, F1 = 2/3.
    expect(tokenF1("zorp zorp quib", "zorp quib quib")).toBeCloseTo(2 / 3, 12);
  });

  it("token F1 is 0 with no overlap and with an empty side", () => {
    expect(tokenF1("zorp quib", "fonk glim")).toBe(0);
    expect(tokenF1("", "fonk glim")).toBe(0);
    expect(tokenF1("zorp quib", "")).toBe(0);
  });

  it("multi-answer F1 takes the best predicted part for each gold part and does not penalise extra parts", () => {
    // gold parts "zorp quib" and "fonk"; the prediction holds both exactly, plus the extra part "mavt": (1 + 1) / 2 = 1.
    expect(multiAnswerF1("fonk, zorp quib, mavt", "zorp quib, fonk")).toBeCloseTo(1, 12);
    // gold parts "zorp quib" and "fonk glim"; the one prediction part "zorp mavt":
    // against "zorp quib" precision 1/2, recall 1/2, F1 1/2; against "fonk glim" 0. Mean (1/2 + 0) / 2 = 1/4.
    expect(multiAnswerF1("zorp mavt", "zorp quib, fonk glim")).toBeCloseTo(1 / 4, 12);
  });

  it("category 1 scores with the multi-answer F1", () => {
    expect(scoreLocomoAnswer(1, "zorp mavt", "zorp quib, fonk glim")).toBeCloseTo(1 / 4, 12);
  });

  it("category 3 truncates the gold answer at the first semicolon, and category 4 does not", () => {
    const gold = "zorp quib; then fonk glim";
    // Category 3: gold becomes "zorp quib", an exact match, F1 = 1.
    expect(scoreLocomoAnswer(3, "zorp quib", gold)).toBeCloseTo(1, 12);
    // Category 4: gold tokens {zorp quib then fonk glim}; 2 in common; precision 1, recall 2/5; F1 = 2 * (2/5) / (7/5) = 4/7.
    expect(scoreLocomoAnswer(4, "zorp quib", gold)).toBeCloseTo(4 / 7, 12);
  });

  it("category 5 scores 1 only for an abstaining prediction", () => {
    expect(scoreLocomoAnswer(5, "No information available.", "n/a")).toBe(1);
    expect(scoreLocomoAnswer(5, "Mavt went to the plim.", "n/a")).toBe(0);
  });
});
