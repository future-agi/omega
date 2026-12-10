/** Hand-computed expectations for the retrieval metrics, the exact paired test and the LoCoMo scorer. */
import { describe, expect, it } from "vitest";
import { completeRanking, dcg, evaluateRetrieval, evaluateRetrievalTurnToSession, mean, ndcg } from "./metrics.js";
import { binarise, exactMcNemar, formatMcNemar, pairByUnitId } from "./paired-test.js";
import { exactMatchScore, multiAnswerF1, normalizeAnswer, scoreLocomoAnswer, tokenF1 } from "./locomo-scorer.js";

const corpus = ["a", "b", "c", "d"];

describe("dcg / ndcg (upstream variant: first two positions undiscounted)", () => {
  it("dcg([1,0,1],3) = 1 + 0/log2(2) + 1/log2(3)", () => {
    expect(dcg([1, 0, 1], 3)).toBeCloseTo(1 + 1 / Math.log2(3), 10);
    expect(dcg([1, 1], 2)).toBe(2); // position 2 has weight 1, not the textbook 0.6309
    expect(dcg([], 5)).toBe(0);
    expect(dcg([1, 1, 1], 1)).toBe(1); // k truncates
  });
  it("ndcg of ranking [b,a,c,d] with evidence {a,c} at k=3 is (1+1/log2 3)/2", () => {
    expect(ndcg([1, 0, 2, 3], new Set(["a", "c"]), corpus, 3)).toBeCloseTo((1 + 1 / Math.log2(3)) / 2, 10);
  });
  it("is 1 for the ideal ranking and 0 when no evidence exists in the corpus", () => {
    expect(ndcg([0, 2, 1, 3], new Set(["a", "c"]), corpus, 4)).toBeCloseTo(1, 10);
    expect(ndcg([0, 1, 2, 3], new Set(["zzz"]), corpus, 4)).toBe(0);
  });
});

describe("evaluateRetrieval", () => {
  it("recallAny is soft, recallAll needs every evidence item inside k, rr uses the first hit", () => {
    const m = evaluateRetrieval([3, 0, 1, 2], new Set(["a", "c"]), corpus, 2);
    expect(m).toMatchObject({ k: 2, recallAny: 1, recallAll: 0, reciprocalRank: 1 / 2 });
    const all = evaluateRetrieval([3, 0, 2, 1], new Set(["a", "c"]), corpus, 3);
    expect(all.recallAll).toBe(1);
    const none = evaluateRetrieval([3, 1, 0, 2], new Set(["a"]), corpus, 2);
    expect(none).toMatchObject({ recallAny: 0, recallAll: 0, reciprocalRank: 0, ndcgAny: 0 });
  });
  it("empty evidence set never counts as recall-all", () => {
    expect(evaluateRetrieval([0, 1], new Set(), corpus, 2).recallAll).toBe(0);
  });
  it("turn->session grows k until k distinct sessions are in the window, reports the requested k", () => {
    const turns = ["s1_0", "s1_1", "s1_2", "s2_0", "s3_0"];
    // top-2 turns are both session s1; k=2 must widen to include s2. Evidence is session s2.
    const m = evaluateRetrievalTurnToSession([0, 1, 3, 2, 4], ["s2_0"], turns, 2);
    expect(m.k).toBe(2);
    expect(m.recallAny).toBe(1);
    // without widening, evidence at ranking position 3 would have been missed at k=2
    expect(evaluateRetrieval([0, 1, 3, 2, 4], new Set(["s2_0"]), turns, 2).recallAny).toBe(0);
  });
});

describe("completeRanking / mean", () => {
  it("returned ids first (deduped, unknown ids dropped), then the rest of the corpus in natural order", () => {
    const r = completeRanking(["c", "zzz", "c", "a"], corpus);
    expect(r).toEqual({ rankings: [2, 0, 1, 3], returnedCount: 2 });
  });
  it("mean of empty is 0, not NaN", () => {
    expect(mean([])).toBe(0);
    expect(mean([1, 2, 6])).toBe(3);
  });
});

describe("exactMcNemar (exact sign test)", () => {
  const mk = (pairs: Array<[number, number]>) => pairs.map(([a, b], i) => ({ unitId: `q${i}`, a, b }));
  it("7 vs 7 discordant is an exact tie with p = 1", () => {
    const r = exactMcNemar(mk([...Array(7).fill([1, 0]), ...Array(7).fill([0, 1]), ...Array(5).fill([1, 1])]));
    expect(r).toMatchObject({ n: 19, onlyA: 7, onlyB: 7, bothCorrect: 5, bothWrong: 0, pValue: 1, favours: "tie", difference: 0 });
  });
  it("0 vs 5 discordant: p = 2 * (1/32) = 0.0625", () => {
    const r = exactMcNemar(mk(Array(5).fill([0, 1])));
    expect(r.pValue).toBeCloseTo(0.0625, 12);
    expect(r.favours).toBe("b");
    expect(r.difference).toBeCloseTo(-1, 12);
  });
  it("9 vs 1 discordant: p = 2 * (1 + 10)/1024", () => {
    const r = exactMcNemar(mk([...Array(9).fill([1, 0]), [0, 1]]));
    expect(r.pValue).toBeCloseTo(22 / 1024, 12);
    expect(r.favours).toBe("a");
  });
  it("no discordant pairs -> p = 1 (the chi-square form would be undefined)", () => {
    expect(exactMcNemar(mk([[1, 1], [0, 0]])).pValue).toBe(1);
    expect(exactMcNemar([]).difference).toBe(0);
  });
  it("is stable at n=1500 where a factorial would overflow", () => {
    const r = exactMcNemar(mk([...Array(900).fill([1, 0]), ...Array(627).fill([0, 1])]));
    expect(r.pValue).toBeGreaterThan(0);
    expect(r.pValue).toBeLessThan(1e-9);
  });
  it("refuses fractional scores and duplicate units", () => {
    expect(() => exactMcNemar([{ unitId: "x", a: 0.5, b: 1 }])).toThrow(/not 0 or 1/);
    expect(() => exactMcNemar([{ unitId: "x", a: 1, b: 1 }, { unitId: "x", a: 0, b: 0 }])).toThrow(/appears twice/);
  });
  it("formats counts before p", () => {
    expect(formatMcNemar(exactMcNemar(mk(Array(5).fill([0, 1]))))).toBe(
      "0/5 discordant of 5 (both right 0, both wrong 0, n=5), exact p=0.0625"
    );
  });
});

describe("pairByUnitId / binarise", () => {
  it("pairs sorted by id and refuses unpaired sets", () => {
    const out = pairByUnitId(new Map([["b", 1], ["a", 0]]), new Map([["a", 1], ["b", 1]]), "ctx");
    expect(out).toEqual([{ unitId: "a", a: 0, b: 1 }, { unitId: "b", a: 1, b: 1 }]);
    expect(() => pairByUnitId(new Map([["a", 1]]), new Map([["b", 1]]), "ctx")).toThrow(/not scored on the same questions/);
  });
  it("threshold is inclusive; non-finite refused", () => {
    const rule = { graderName: "f1", threshold: 0.5, declaredAPriori: "x" };
    expect([binarise(0.5, rule), binarise(0.4999, rule)]).toEqual([1, 0]);
    expect(() => binarise(Number.NaN, rule)).toThrow(/non-finite/);
  });
});

describe("LoCoMo scorer", () => {
  it("normalizes: commas dropped, articles+and removed, punctuation stripped, spaces collapsed", () => {
    expect(normalizeAnswer("The Cat, and  a Dog!")).toBe("cat dog");
  });
  it("EM compares token sets (order and duplicates ignored)", () => {
    expect(exactMatchScore("dog cat cat", "The cat and dog")).toBe(1);
    expect(exactMatchScore("dog", "cat dog")).toBe(0);
  });
  it("token F1: 'the cat sat' vs 'cat sat down' = 2*1*(2/3)/(1+2/3) = 0.8", () => {
    expect(tokenF1("the cat sat", "cat sat down")).toBeCloseTo(0.8, 12);
    expect(tokenF1("", "cat")).toBe(0);
    expect(tokenF1("running", "runs")).toBe(1); // Porter stem: run
  });
  it("multi-answer F1 is recall-shaped over comma-split gold", () => {
    expect(multiAnswerF1("red, blue, purple", "blue, green")).toBeCloseTo(0.5, 12);
  });
  it("category dispatch: 3 truncates gold at ';', 5 is a literal abstention check", () => {
    expect(scoreLocomoAnswer(3, "paris", "paris; france")).toBe(1);
    expect(scoreLocomoAnswer(2, "paris", "paris; france")).toBeLessThan(1);
    expect(scoreLocomoAnswer(5, "This is Not Mentioned in chat", "x")).toBe(1);
    expect(scoreLocomoAnswer(5, "Paris", "x")).toBe(0);
    expect(scoreLocomoAnswer(1, "red, blue", "red, blue")).toBe(1);
  });
});
