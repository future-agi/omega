import { describe, expect, it } from "vitest";

import { spliceBehindAnchors } from "./splice.js";

/**
 * THE SPLICE — the placement law extracted from join completion so reply promotion could reuse it.
 *
 * These tests pin the four semantics the extraction had to preserve bit-identically, because two
 * measured mechanisms now share this loop and a drift here would move both their numbers at once.
 */

const entry = (id: string) => ({ id });

describe("spliceBehindAnchors", () => {
  it("is a permutation — same multiset of ids, no duplicates, nothing dropped", () => {
    const input = [entry("a"), entry("b"), entry("c"), entry("d")];
    const { ordered } = spliceBehindAnchors(input, 2, 1, (index) => (index === 0 ? [[entry("d"), "why"]] : []));
    expect(ordered.map((e) => e.id)).toEqual(["a", "d", "b", "c"]);
  });

  it("preserves rank 1 by construction — the anchor is emitted before its completions", () => {
    const input = [entry("a"), entry("b"), entry("c")];
    const { ordered } = spliceBehindAnchors(input, 3, 2, () => [
      [entry("c"), 1],
      [entry("b"), 2]
    ]);
    expect(ordered[0]?.id).toBe("a");
  });

  it("skips an already-placed completion WITHOUT spending the anchor's budget", () => {
    // Anchor "a" yields "b" (already at rank 2, will be placed when reached — but at anchor time it
    // is NOT yet placed, so it splices) — the semantics under test are on anchor 2: "b" yields "c"
    // first, but "c" was already spliced behind "a"; the skip must not consume the budget, so "d"
    // still gets the slot.
    const input = [entry("a"), entry("b"), entry("c"), entry("d")];
    const { ordered, details } = spliceBehindAnchors(input, 2, 1, (index) => {
      if (index === 0) return [[entry("c"), "a→c"]];
      if (index === 1) return [
        [entry("c"), "b→c"],
        [entry("d"), "b→d"]
      ];
      return [];
    });
    expect(ordered.map((e) => e.id)).toEqual(["a", "c", "b", "d"]);
    // First placement wins: "c" carries the anchor that actually placed it.
    expect(details.get("c")).toBe("a→c");
    expect(details.get("d")).toBe("b→d");
    expect(details.size).toBe(2);
  });

  it("stamps details ONLY for completions that were actually placed", () => {
    const input = [entry("a"), entry("b")];
    const { details } = spliceBehindAnchors(input, 1, 1, () => [[entry("b"), "placed"]]);
    expect(details.size).toBe(1);
    const none = spliceBehindAnchors(input, 0, 1, () => [[entry("b"), "never"]]);
    expect(none.details.size).toBe(0);
    expect(none.ordered.map((e) => e.id)).toEqual(["a", "b"]);
  });

  it("reads no completions past the per-anchor budget — the iterable is abandoned", () => {
    const input = [entry("a"), entry("b"), entry("c")];
    let pulled = 0;
    function* completions(): Generator<readonly [{ id: string }, string]> {
      pulled += 1;
      yield [entry("c"), "one"];
      pulled += 1;
      yield [entry("b"), "two"];
    }
    spliceBehindAnchors(input, 1, 1, () => completions());
    expect(pulled).toBe(1);
  });
});
