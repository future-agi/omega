import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { exactMatchScore, multiAnswerF1, normalizeAnswer, scoreLocomoAnswer, tokenF1 } from "./locomo-scorer.js";
import { porterStem } from "./porter-stemmer.js";

interface ScorerCase {
  readonly id: string;
  readonly category: number;
  readonly prediction: string;
  readonly gold: string;
  readonly normalized: string;
  readonly em: number;
  readonly tokenF1: number;
  readonly multiAnswerF1: number;
  readonly score: number;
}

interface SyntheticGolden {
  readonly provenance: string;
  readonly stems: Record<string, string>;
  readonly groups: Record<string, readonly ScorerCase[]>;
}

// Load unconditionally: a missing or malformed fixture fails the suite. Expectations come from
// the scorer rules on invented inputs, not from a run of the upstream or TypeScript scorer.
const fixture: SyntheticGolden = JSON.parse(readFileSync(new URL("./testdata/scorer-golden-synthetic.json", import.meta.url), "utf8"));
const expectedGroups = [
  "exact-set-match", "case-folding", "ascii-punctuation", "article-boundaries", "whitespace",
  "partial-token-f1", "multiset-token-f1", "zero-overlap", "numbers", "dates-category-2",
  "multi-answer-category-1", "semicolon-dispatch", "adversarial-category-5", "empty-inputs",
  "unicode", "porter-stem-overlap"
];

describe("LoCoMo scorer regressions on synthetic input", () => {
  it("includes synthetic cases for each scorer behavior", () => {
    expect(fixture.provenance).toBe("synthetic, written for Omega tests; no benchmark text");
    expect(Object.keys(fixture.groups).sort()).toEqual([...expectedGroups].sort());
    expect(Object.values(fixture.groups).flat()).toHaveLength(128);
    expect(Object.keys(fixture.stems)).toHaveLength(24);
    for (const cases of Object.values(fixture.groups)) {
      expect(cases).toHaveLength(8);
      expect(new Set(cases.map(({ id }) => id)).size).toBe(cases.length);
    }
  });

  describe.each(Object.entries(fixture.groups))("%s", (_group, cases) => {
    it.each(cases)("$id", ({ category, prediction, gold, normalized, em, tokenF1: f1, multiAnswerF1: multi, score }) => {
      expect(normalizeAnswer(prediction), "normalization").toBe(normalized);
      expect(exactMatchScore(prediction, gold), "exact match").toBe(em);
      expect(tokenF1(prediction, gold), "token F1").toBeCloseTo(f1, 10);
      expect(multiAnswerF1(prediction, gold), "multi-answer F1").toBeCloseTo(multi, 10);
      expect(scoreLocomoAnswer(category, prediction, gold), "category score").toBeCloseTo(score, 10);
    });
  });

  it.each(Object.entries(fixture.stems))("stems %s to %s", (word, stem) => {
    expect(porterStem(word)).toBe(stem);
  });
});
