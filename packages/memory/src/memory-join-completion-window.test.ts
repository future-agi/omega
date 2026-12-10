import { describe, expect, it } from "vitest";

import {
  DEFAULT_MEMORY_JOIN_ANCHORS,
  DEFAULT_MEMORY_JOIN_COMPLETIONS,
  joinCompleteRanking
} from "./memory-join-completion.js";

/**
 * JOIN COMPLETION, THE TOP-k WINDOW — the arithmetic that cost LongMemEval a fifth of its `@5`.
 *
 * ## Why this file exists beside `memory-join-completion.test.ts`
 *
 * That file pins the ALGEBRA and it pins it well: the output is a permutation, rank 1 never moves, a
 * worthless term cannot buy a promotion. **Every one of those properties is true of the WHOLE list,
 * and a caller is never returned the whole list.** A caller is returned the top k, and a permutation
 * that is harmless over 244 elements is not harmless over the first five of them: a splice inside the
 * window pushes the back of the window out of it, and what fell out is invisible to every assertion
 * about the multiset.
 *
 * That gap was not theoretical. MEASURED at `97a9e335`, shipping arm, LongMemEval `s` n=419
 * (sealed LME bisect record): the mechanism consumed **3.16 of the five
 * top slots on 417 of 419 questions** and displaced evidence **142 times against 13 promotions**,
 * taking `recall_all@5` from **0.7542 to 0.5537** — b=93, c=9, exact McNemar **p=9.98e-19**. The
 * benchmark's own suite was green throughout, because nothing in it looked at a window.
 *
 * So these tests state the displacement as arithmetic on the shipping constants. They are not a
 * judgement on whether the mechanism should ship — that is a measured question and it lives on the
 * page above. They exist so that the SIZE of what it does to a small k is a fact in the suite rather
 * than a discovery on a benchmark, and so that changing either budget constant moves a number a
 * reader can see.
 */

/** Every token is worth 1; the weighting is not what these tests are about. */
const flat = (): number => 1;

/**
 * The corpus SHAPE that puts the budget under load, and it is the shape a real ranking has.
 *
 * A first attempt at this fixture gave every candidate its own distinct query term, and the mechanism
 * came out as the IDENTITY — because when every neighbour is an equally good completion, the best
 * completions are simply the next records in order and nothing moves. That is worth recording: **join
 * completion is only expensive when the top of the ranking is near-duplicates and the completion has
 * to be fetched from deep in the list**, which is exactly what `SHIPPING-MECHANISM-2026-07-28.md` §2
 * measured the real ranking to be (the top of the shipping order is lexically-similar candidates, and
 * the missing partner sits at median rank 45).
 *
 * So: `head` records are near-duplicates carrying only the common term, `filler` likewise, and the
 * genuinely completing records sit BELOW the widest cutoff under test.
 */
const COMMON = "t0";
const displacingRanking = (
  head: number,
  filler: number,
  deep: number
): { id: string; tokens: Set<string> }[] => [
  // The anchors. Each carries the common term and nothing else, so none of them completes another —
  // a candidate whose tokens the anchor wholly contains is refused (see `memory-join-completion.ts`).
  ...Array.from({ length: head }, (_, i) => ({ id: `r${i}`, tokens: new Set([COMMON]) })),
  // Filler, same shape: it occupies ranks and can never be promoted.
  ...Array.from({ length: filler }, (_, i) => ({ id: `f${i}`, tokens: new Set([COMMON]) })),
  // The completions, at the BOTTOM of the ranking: each adds one rare term and bridges on the common
  // one, so each is strictly the best available completion for whichever anchor reaches it first.
  ...Array.from({ length: deep }, (_, i) => ({ id: `d${i}`, tokens: new Set([COMMON, `t${i + 1}`]) }))
];

const termsFor = (deep: number): Set<string> =>
  new Set([COMMON, ...Array.from({ length: deep }, (_, i) => `t${i + 1}`)]);

describe("join completion: what a splice costs the top-k WINDOW", () => {
  it("retains only 2 of the original top 5 at the shipping budget, and names the number", () => {
    const candidates = displacingRanking(10, 90, 20);
    const { ordered } = joinCompleteRanking(candidates, termsFor(20), flat);

    const originalTop5 = new Set(candidates.slice(0, 5).map((c) => c.id));
    const survivors = ordered.slice(0, 5).filter((c) => originalTop5.has(c.id));

    // anchor, completion, completion, anchor, completion -> two anchors survive in five slots.
    expect(DEFAULT_MEMORY_JOIN_COMPLETIONS).toBe(2);
    expect(survivors.map((c) => c.id)).toEqual(["r0", "r1"]);
    expect(survivors).toHaveLength(2);
    // Stated as the ratio a reader can carry: 60% of the window is promotions.
    expect(5 - survivors.length).toBe(3);
  });

  it("bounds surviving originals by ceil(k / (1 + completions)) at every k inside the anchor budget", () => {
    const candidates = displacingRanking(10, 90, 20);
    const { ordered } = joinCompleteRanking(candidates, termsFor(20), flat);

    for (const k of [1, 2, 3, 5, 10, 20, 30]) {
      const original = new Set(candidates.slice(0, k).map((c) => c.id));
      const survivors = ordered.slice(0, k).filter((c) => original.has(c.id)).length;
      const bound = Math.ceil(k / (1 + DEFAULT_MEMORY_JOIN_COMPLETIONS));
      expect(survivors, `k=${k}`).toBeLessThanOrEqual(bound);
    }
  });

  it("splices NOTHING at k=1, which is the only cutoff the mechanism cannot move", () => {
    const candidates = displacingRanking(10, 90, 20);
    const { ordered, completions } = joinCompleteRanking(candidates, termsFor(20), flat);

    expect(ordered[0]?.id).toBe(candidates[0]?.id);
    expect(completions.has(candidates[0]!.id)).toBe(false);
    // The measured consequence: `recall_all@1` was one of the two cells that pinned exactly across the
    // regression, and this is why. The other is k=50, where the splice budget is small against the
    // window rather than absent from it — see the next test.
  });

  it("saturates: the cost is a FIXED tax, so it shrinks as a share of a widening window", () => {
    const candidates = displacingRanking(10, 90, 20);
    const { ordered } = joinCompleteRanking(candidates, termsFor(20), flat);

    const share = (k: number): number => {
      const original = new Set(candidates.slice(0, k).map((c) => c.id));
      return ordered.slice(0, k).filter((c) => original.has(c.id)).length / k;
    };

    // Total splices can never exceed anchors * completions, whatever k is.
    const maxSplices = DEFAULT_MEMORY_JOIN_ANCHORS * DEFAULT_MEMORY_JOIN_COMPLETIONS;
    expect(maxSplices).toBe(20);
    expect(share(5)).toBeLessThan(share(50));
    expect(share(50)).toBeGreaterThan(0.5);
    // 50 slots, at most 20 of them promotions: at least 30 originals survive. This is the arithmetic
    // behind `recall_all@50` measuring 0.9833 identically with the mechanism on and off.
    const originalTop50 = new Set(candidates.slice(0, 50).map((c) => c.id));
    expect(ordered.slice(0, 50).filter((c) => originalTop50.has(c.id)).length).toBeGreaterThanOrEqual(
      50 - maxSplices
    );
  });

  it("cannot help a record it displaced, because a displaced record is not in the window it left", () => {
    const candidates = displacingRanking(10, 90, 20);
    const { ordered } = joinCompleteRanking(candidates, termsFor(20), flat);

    const inWindow = new Set(ordered.slice(0, 5).map((c) => c.id));
    const displaced = candidates.slice(0, 5).filter((c) => !inWindow.has(c.id));

    // Three of the original five are outside the window the caller sees. This is the asymmetry the
    // benchmark measured as 142 evidence items displaced against 13 promoted at k=5: a promotion can
    // only reach INTO the window, and a displacement can only push OUT of it, so the two are not
    // symmetric bets on the same slot.
    expect(displaced.map((c) => c.id)).toEqual(["r2", "r3", "r4"]);
    for (const record of displaced) {
      expect(ordered.findIndex((c) => c.id === record.id)).toBeGreaterThanOrEqual(5);
    }
  });

  it("is still a permutation — the window cost is a WINDOW cost, not a lost record", () => {
    const candidates = displacingRanking(10, 90, 20);
    const { ordered } = joinCompleteRanking(candidates, termsFor(20), flat);

    expect(ordered).toHaveLength(candidates.length);
    expect([...ordered].map((c) => c.id).sort()).toEqual([...candidates].map((c) => c.id).sort());
    // Which is exactly why an assertion over the multiset cannot see any of the four tests above.
  });

  it("a budget of zero completions is the identity, so the tax is attributable to the budget alone", () => {
    const candidates = displacingRanking(10, 90, 20);
    const { ordered } = joinCompleteRanking(candidates, termsFor(20), flat, { completions: 0 });

    expect(ordered.map((c) => c.id)).toEqual(candidates.map((c) => c.id));
  });
});
