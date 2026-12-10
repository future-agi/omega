import { describe, it, expect } from "vitest";
import {
  createKeepBestRatchet,
  meritFromVerdict,
  compareMerit,
  type RatchetMerit,
} from "./keep-best-ratchet.js";

const m = (verdictRank: number, strongPassed = 0, weakPassed = 0, size = Number.POSITIVE_INFINITY): RatchetMerit => ({
  verdictRank,
  strongPassed,
  weakPassed,
  size,
});

describe("compareMerit — lexicographic ordering", () => {
  it("ranks verdict first (pass > inconclusive > fail)", () => {
    expect(compareMerit(m(2), m(1))).toBeGreaterThan(0);
    expect(compareMerit(m(1), m(0))).toBeGreaterThan(0);
    expect(compareMerit(m(0), m(2))).toBeLessThan(0);
  });

  it("breaks verdict ties by strong-passed count (dominant signal)", () => {
    expect(compareMerit(m(1, 3), m(1, 1))).toBeGreaterThan(0);
    expect(compareMerit(m(1, 1), m(1, 3))).toBeLessThan(0);
  });

  it("a single strong pass outweighs many weak passes", () => {
    expect(compareMerit(m(1, 1, 0), m(1, 0, 99))).toBeGreaterThan(0);
  });

  it("breaks remaining ties by SMALLER size (Occam)", () => {
    expect(compareMerit(m(2, 1, 1, 100), m(2, 1, 1, 500))).toBeGreaterThan(0);
    expect(compareMerit(m(2, 1, 1, 500), m(2, 1, 1, 100))).toBeLessThan(0);
  });

  it("equal merit compares to 0", () => {
    expect(compareMerit(m(2, 1, 1, 100), m(2, 1, 1, 100))).toBe(0);
  });
});

describe("meritFromVerdict", () => {
  it("maps verdict labels to ranks", () => {
    expect(meritFromVerdict("pass").verdictRank).toBe(2);
    expect(meritFromVerdict("inconclusive").verdictRank).toBe(1);
    expect(meritFromVerdict("insufficient").verdictRank).toBe(1);
    expect(meritFromVerdict("fail").verdictRank).toBe(0);
  });

  it("treats unknown size as worst (Infinity) so a known-smaller attempt wins ties", () => {
    const unknown = meritFromVerdict("pass");
    const known = meritFromVerdict("pass", { size: 200 });
    expect(unknown.size).toBe(Number.POSITIVE_INFINITY);
    expect(compareMerit(known, unknown)).toBeGreaterThan(0);
  });

  it("carries strong/weak counts through", () => {
    const merit = meritFromVerdict("inconclusive", { strongPassed: 2, weakPassed: 1, size: 50 });
    expect(merit).toEqual({ verdictRank: 1, strongPassed: 2, weakPassed: 1, size: 50 });
  });
});

describe("createKeepBestRatchet — the no-regress guarantee", () => {
  it("keeps the best across a regressing sequence (the torch regression)", () => {
    const r = createKeepBestRatchet<string>();
    // attempt 0: a strong partial (the good one)
    expect(r.record("good", meritFromVerdict("inconclusive", { strongPassed: 2 }), 0)).toBe(true);
    // attempt 1: a "fix" that REGRESSES — must NOT become incumbent
    expect(r.record("churned", meritFromVerdict("fail", { strongPassed: 0 }), 1)).toBe(false);
    expect(r.best()?.ref).toBe("good");
    expect(r.best()?.attempt).toBe(0);
    // the loop ended on the churned state ⇒ caller learns it must restore the best
    expect(r.currentIsBest("churned")).toBe(false);
    expect(r.currentIsBest("good")).toBe(true);
  });

  it("adopts a strict improvement", () => {
    const r = createKeepBestRatchet<string>();
    r.record("v1", meritFromVerdict("fail"), 0);
    expect(r.record("v2", meritFromVerdict("inconclusive", { strongPassed: 1 }), 1)).toBe(true);
    expect(r.record("v3", meritFromVerdict("pass", { strongPassed: 3 }), 2)).toBe(true);
    expect(r.best()?.ref).toBe("v3");
  });

  it("keeps the EARLIER attempt on an equal-merit tie (no needless churn)", () => {
    const r = createKeepBestRatchet<string>();
    r.record("first", meritFromVerdict("pass", { strongPassed: 1, size: 100 }), 0);
    expect(r.record("second", meritFromVerdict("pass", { strongPassed: 1, size: 100 }), 1)).toBe(false);
    expect(r.best()?.ref).toBe("first");
  });

  it("counts attempts and is empty before any record", () => {
    const r = createKeepBestRatchet<string>();
    expect(r.best()).toBeUndefined();
    expect(r.currentIsBest("anything")).toBe(false);
    r.record("a", meritFromVerdict("fail"));
    r.record("b", meritFromVerdict("fail"));
    expect(r.count()).toBe(2);
  });

  it("honours a custom equality test", () => {
    const r = createKeepBestRatchet<{ id: number }>({ eq: (a, b) => a.id === b.id });
    r.record({ id: 1 }, meritFromVerdict("pass", { strongPassed: 1 }));
    expect(r.currentIsBest({ id: 1 })).toBe(true); // different object, same id
    expect(r.currentIsBest({ id: 2 })).toBe(false);
  });
});
