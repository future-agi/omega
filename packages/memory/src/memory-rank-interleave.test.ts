import { describe, expect, it } from "vitest";

import {
  DEFAULT_MEMORY_LEG_INTERLEAVE,
  interleaveRankings
} from "./rank/index.js";

/** The identity used by every case below; the ids are the items. */
const id = (x: string): string => x;

describe("interleaveRankings", () => {
  it("never re-decides the head — out[0] is always primary[0]", () => {
    // This is the property that separates the law from rank fusion, and it is the reason the measured
    // `recall_all@1` moved by ZERO questions on 1527. A fusion arm moved it by 25.
    const primary = ["a", "b", "c", "d"];
    for (const secondary of [
      ["d", "c", "b", "a"],
      ["b", "a", "d", "c"],
      ["a", "b", "c", "d"]
    ]) {
      expect(interleaveRankings(primary, secondary, id)[0]).toBe("a");
    }
  });

  it("is a permutation — nothing is introduced and nothing is dropped", () => {
    const primary = ["a", "b", "c", "d", "e"];
    const out = interleaveRankings(primary, ["e", "d", "c", "b", "a"], id);
    expect(out).toHaveLength(primary.length);
    expect([...out].sort()).toEqual([...primary].sort());
    expect(new Set(out).size).toBe(out.length);
  });

  it("alternates one slot each, starting with primary", () => {
    // primary a b c d, secondary d c b a  ->  a (primary), d (secondary), b, c
    expect(interleaveRankings(["a", "b", "c", "d"], ["d", "c", "b", "a"], id)).toEqual([
      "a",
      "d",
      "b",
      "c"
    ]);
  });

  it("is the identity when both orders agree", () => {
    const primary = ["a", "b", "c", "d", "e", "f"];
    expect(interleaveRankings(primary, [...primary], id)).toEqual(primary);
  });

  it("REFUSES to admit a record the primary list never contained", () => {
    // `secondary` is a re-ordering of the same admitted set. If it could introduce an id, this
    // function would be making an admission decision, and admission is where the tenant boundary
    // lives — a permutation must never be able to widen what a caller may see.
    const out = interleaveRankings(["a", "b"], ["intruder", "b", "a"], id);
    expect(out).toEqual(["a", "b"]);
    expect(out).not.toContain("intruder");
  });

  it("terminates and stays a permutation when secondary is empty, short, or entirely foreign", () => {
    const primary = ["a", "b", "c"];
    expect(interleaveRankings(primary, [], id)).toEqual(primary);
    expect(interleaveRankings(primary, ["c"], id)).toEqual(["a", "c", "b"]);
    expect(interleaveRankings(primary, ["x", "y", "z"], id)).toEqual(primary);
  });

  it("handles the degenerate lists a caller can really produce", () => {
    expect(interleaveRankings([], ["a"], id)).toEqual([]);
    expect(interleaveRankings(["a"], ["a"], id)).toEqual(["a"]);
  });

  it("reads identity through idOf, not through object identity", () => {
    // The two orders come from two different passes over the same results, so the same record can be
    // two different objects. A set keyed on the object would silently duplicate it.
    type Row = { readonly key: string; readonly from: string };
    const primary: Row[] = [
      { key: "a", from: "additive" },
      { key: "b", from: "additive" },
      { key: "c", from: "additive" }
    ];
    const secondary: Row[] = [
      { key: "c", from: "cosine" },
      { key: "b", from: "cosine" },
      { key: "a", from: "cosine" }
    ];
    const out = interleaveRankings(primary, secondary, (row) => row.key);
    expect(out.map((row) => row.key)).toEqual(["a", "c", "b"]);
    expect(new Set(out.map((row) => row.key)).size).toBe(3);
  });

  it("puts a record the secondary order ranks first into the top 3 even when primary buries it", () => {
    // The measured shape: the gold answer turn sits at rank 13 under the additive order with a HIGHER
    // cosine than the record at rank 1. One interleaved slot is all it needs.
    const primary = ["q-turn", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10", "answer"];
    const secondary = ["answer", "q-turn", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10"];
    const out = interleaveRankings(primary, secondary, id);
    expect(out.indexOf("answer")).toBeLessThan(3);
    expect(out[0]).toBe("q-turn");
  });

  it("ships OFF until an in-store measurement says otherwise", () => {
    // The selection was made on an OFFLINE permutation of a returned set, which this program prices at
    // +/-0.005 — the same order as the gain. The constant is the record of that fact.
    expect(DEFAULT_MEMORY_LEG_INTERLEAVE).toBe(false);
  });
});
