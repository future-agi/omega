import { describe, expect, it } from "vitest";
import {
  DEFAULT_MEMORY_ASSOCIATION_ANCHORS,
  DEFAULT_MEMORY_ASSOCIATION_PERIOD,
  DEFAULT_MEMORY_LEXICAL_ASSOCIATION,
  associateRanking
} from "./memory-lexical-association.js";
import { InMemoryMemoryStore } from "./stores/memory.js";

const candidate = (id: string, text: string) => ({ id, tokens: new Set(text.split(" ")) });

/** A ceiling made of a term list: everything named is REFUSED (weight 0), everything else is rare. */
const weightsExcept = (refused: readonly string[], weight: (token: string) => number = () => 1) => {
  const deny = new Set(refused);
  return (token: string) => (deny.has(token) ? 0 : weight(token));
};

describe("associateRanking", () => {
  it("is a permutation — same multiset, same length, no id introduced or dropped", () => {
    const candidates = Array.from({ length: 40 }, (_, i) => candidate(`r${i}`, `t${i % 7} common`));
    const { ordered } = associateRanking(candidates, weightsExcept(["common"]), { anchors: 3, period: 4 });
    expect(ordered).toHaveLength(candidates.length);
    expect([...ordered].map((c) => c.id).sort()).toEqual(candidates.map((c) => c.id).sort());
    expect(new Set(ordered.map((c) => c.id)).size).toBe(candidates.length);
  });

  it("never moves rank 1 — the channel's first slot is the period, and the period is above 1", () => {
    const candidates = [
      candidate("top", "alpha beta"),
      candidate("a2", "gamma"),
      candidate("a3", "delta"),
      candidate("deep", "alpha")
    ];
    const { ordered } = associateRanking(candidates, weightsExcept([]), { anchors: 3, period: 2 });
    expect(ordered[0]?.id).toBe("top");
  });

  it("REFUSES a term the caller weights at zero — a promotion may not rest on a ubiquitous word", () => {
    // `the` is in everything, so the ceiling refuses it. It is the ONLY thing `deep` shares with the
    // anchors, so the channel must place nothing at all and the order must come back untouched.
    const candidates = [
      candidate("a1", "the alpha"),
      candidate("a2", "the beta"),
      candidate("filler1", "gamma"),
      candidate("filler2", "delta"),
      candidate("deep", "the epsilon")
    ];
    const { ordered, associations } = associateRanking(candidates, weightsExcept(["the"]), {
      anchors: 2,
      period: 3
    });
    expect(associations.size).toBe(0);
    expect(ordered.map((c) => c.id)).toEqual(["a1", "a2", "filler1", "filler2", "deep"]);
  });

  it("promotes the record that shares a RARE term with a leading result, into the period's slot", () => {
    const candidates = [
      candidate("a1", "zebra alpha"),
      candidate("a2", "beta"),
      candidate("f1", "gamma"),
      candidate("f2", "delta"),
      candidate("f3", "epsilon"),
      candidate("deep", "zebra omega")
    ];
    const { ordered, associations } = associateRanking(candidates, weightsExcept([]), {
      anchors: 2,
      period: 3
    });
    expect(ordered.map((c) => c.id)).toEqual(["a1", "a2", "deep", "f1", "f2", "f3"]);
    const hit = associations.get("deep");
    expect(hit).toBeDefined();
    expect(hit?.via).toBe("a1");
    expect(hit?.terms).toEqual(["zebra"]);
    expect(hit?.slot).toBe(3);
    expect(hit?.mass).toBeGreaterThan(0);
  });

  it("scores by the SINGLE STRONGEST anchor, not by the sum across anchors", () => {
    // `spread` shares one cheap term with each of three anchors; `focused` shares one expensive term
    // with one anchor. Summing would rank `spread` first (3 x 1 against 1 x 2.5) — which is the
    // pedestal defect the ceiling exists to prevent, one level up. `max` must prefer `focused`.
    const weight = (token: string) => (token === "rare" ? 2.5 : 1);
    const candidates = [
      candidate("a1", "cheap1 rare"),
      candidate("a2", "cheap2"),
      candidate("a3", "cheap3"),
      candidate("f1", "x"),
      candidate("spread", "cheap1 cheap2 cheap3"),
      candidate("focused", "rare")
    ];
    const { ordered, associations } = associateRanking(candidates, weightsExcept([], weight), {
      anchors: 3,
      period: 4
    });
    expect(ordered[3]?.id).toBe("focused");
    expect(associations.get("focused")?.mass).toBe(2.5);
    expect(associations.get("spread")).toBeUndefined();
  });

  it("gives the channel one slot in every `period` and no more", () => {
    const candidates = [
      candidate("a1", "k1 k2 k3 k4"),
      ...Array.from({ length: 8 }, (_, i) => candidate(`f${i}`, `filler${i}`)),
      candidate("d1", "k1"),
      candidate("d2", "k2"),
      candidate("d3", "k3")
    ];
    const { ordered, associations } = associateRanking(candidates, weightsExcept([]), {
      anchors: 1,
      period: 3
    });
    // Slots 3, 6, 9 belong to the channel; nothing else does.
    expect([...associations.values()].map((hit) => hit.slot).sort((a, b) => a - b)).toEqual([3, 6, 9]);
    expect(ordered[2]?.id).toBe("d1");
    expect(ordered[5]?.id).toBe("d2");
    expect(ordered[8]?.id).toBe("d3");
  });

  it("hands the slot back to the base ranking when the channel has nothing left", () => {
    const candidates = [
      candidate("a1", "k1"),
      ...Array.from({ length: 9 }, (_, i) => candidate(`f${i}`, `filler${i}`)),
      candidate("d1", "k1")
    ];
    const { ordered, associations } = associateRanking(candidates, weightsExcept([]), {
      anchors: 1,
      period: 3
    });
    expect(associations.size).toBe(1);
    // Slot 3 is the channel's; slots 6 and 9 revert, so the order after slot 3 is the base ranking.
    expect(ordered.map((c) => c.id)).toEqual([
      "a1",
      "f0",
      "d1",
      "f1",
      "f2",
      "f3",
      "f4",
      "f5",
      "f6",
      "f7",
      "f8"
    ]);
  });

  it("refuses a period of 1 or less rather than handing the channel every slot", () => {
    const candidates = [
      candidate("a1", "k"),
      ...Array.from({ length: 6 }, (_, i) => candidate(`f${i}`, `filler${i}`)),
      candidate("d1", "k")
    ];
    const at1 = associateRanking(candidates, weightsExcept([]), { anchors: 1, period: 1 });
    const atDefault = associateRanking(candidates, weightsExcept([]), { anchors: 1 });
    expect(at1.ordered.map((c) => c.id)).toEqual(atDefault.ordered.map((c) => c.id));
    expect(atDefault.associations.get("d1")?.slot).toBe(DEFAULT_MEMORY_ASSOCIATION_PERIOD);
  });

  it("is the identity when there are no anchors, no candidates past them, or no rare vocabulary", () => {
    const candidates = [candidate("a", "x"), candidate("b", "x"), candidate("c", "x")];
    expect(associateRanking(candidates, weightsExcept([]), { anchors: 0 }).ordered).toBe(candidates);
    expect(associateRanking(candidates, weightsExcept([]), { anchors: 9 }).ordered).toBe(candidates);
    expect(associateRanking(candidates, weightsExcept(["x"]), { anchors: 1 }).ordered).toBe(candidates);
  });

  it("is deterministic — the same input gives the same permutation", () => {
    const candidates = Array.from({ length: 60 }, (_, i) => candidate(`r${i}`, `t${i % 11} u${i % 5}`));
    const once = associateRanking(candidates, weightsExcept([]), { anchors: 5, period: 4 });
    const twice = associateRanking(candidates, weightsExcept([]), { anchors: 5, period: 4 });
    expect(once.ordered.map((c) => c.id)).toEqual(twice.ordered.map((c) => c.id));
  });
});

describe("the channel through a real store", () => {
  const QUERY = "Nate handed";
  /**
   * No embedder, and admission opened with `minScore: -1`.
   *
   * That is not a convenience: it is the mechanism's REACH, made explicit. The channel is a
   * permutation of the ranked list, so it can only promote a record the query already ADMITTED. With
   * the default `minScore` a record sharing no query term scores 0 and is not on the list at all —
   * pinned by the last test in this block. `minScore: -1` admits it, which is the same thing the
   * shipping arm's semantic leg does for free by giving every record a positive cosine.
   */
  const build = async () => {
    const store = new InMemoryMemoryStore();
    // The anchor answers the question. `photobook` is its one RARE token; `the` is in most of the
    // corpus and sits above the ceiling.
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      content: "Nate handed me the photobook",
      tags: [],
      importance: 0.5
    });
    for (let i = 0; i < 12; i += 1) {
      await store.put({
        scope: "workspace",
        workspaceId: "w",
        content: `she handed over the report ${i}`,
        tags: [],
        importance: 0.5
      });
    }
    // Carries NO query term. Its whole claim is the rare word it shares with the anchor.
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      content: "the photobook was from Paris",
      tags: [],
      importance: 0.5
    });
    return store;
  };

  it("is OFF by default, and the default order is untouched", async () => {
    expect(DEFAULT_MEMORY_LEXICAL_ASSOCIATION).toBe(false);
    const store = await build();
    const base = await store.search({
      scopes: ["workspace"],
      workspaceId: "w",
      text: QUERY,
      retrieval: { minScore: -1 },
      limit: 50
    });
    const explicitOff = await store.search({
      scopes: ["workspace"],
      workspaceId: "w",
      text: QUERY,
      retrieval: { minScore: -1, lexicalAssociation: false },
      limit: 50
    });
    expect(base.map((r) => r.record.id)).toEqual(explicitOff.map((r) => r.record.id));
    expect(base.every((r) => r.association === undefined)).toBe(true);
  });

  it("reaches a record with NO query term at all, and stamps why", async () => {
    const store = await build();
    const off = await store.search({
      scopes: ["workspace"],
      workspaceId: "w",
      text: QUERY,
      retrieval: { minScore: -1 },
      limit: 50
    });
    const on = await store.search({
      scopes: ["workspace"],
      workspaceId: "w",
      text: QUERY,
      retrieval: { minScore: -1, lexicalAssociation: true, associationAnchors: 1, associationPeriod: 3 },
      limit: 50
    });
    const isBridge = (r: { record: { content: string } }) => r.record.content.includes("from Paris");
    const bridged = on.find(isBridge);
    expect(bridged).toBeDefined();
    // PROMOTED: it sat outside the third slot on its own score and is in the third slot now.
    expect(off.findIndex(isBridge)).toBeGreaterThan(2);
    expect(on.findIndex(isBridge)).toBe(2);
    expect(bridged?.association?.terms).toEqual(["photobook"]);
    expect(bridged?.association?.via).toBe(on[0]?.record.id);
    expect(bridged?.association?.slot).toBe(3);
    // Still a permutation of the admitted set: same length, same multiset, no duplicate.
    expect(on).toHaveLength(off.length);
    expect(new Set(on.map((r) => r.record.id)).size).toBe(on.length);
    expect(on.map((r) => r.record.id).sort()).toEqual(off.map((r) => r.record.id).sort());
  });

  it("cannot widen what a caller may see — a foreign workspace stays invisible with it on", async () => {
    const store = await build();
    await store.put({
      scope: "workspace",
      workspaceId: "other",
      content: "the photobook belongs to another tenant",
      tags: [],
      importance: 0.5
    });
    const on = await store.search({
      scopes: ["workspace"],
      workspaceId: "w",
      text: QUERY,
      retrieval: { minScore: -1, lexicalAssociation: true, associationAnchors: 1, associationPeriod: 3 },
      limit: 50
    });
    expect(on.some((r) => r.record.workspaceId === "other")).toBe(false);
  });

  it("pins the shipped anchor budget", () => {
    expect(DEFAULT_MEMORY_ASSOCIATION_ANCHORS).toBe(10);
  });

  it("CANNOT reach a record no leg scored — it is a permutation, not an admission", async () => {
    // The limitation, pinned rather than described. At the default `minScore` a record sharing no
    // query term scores 0, never enters the ranked list, and the channel has nothing to promote. This
    // is the boundary of the mechanism and it is why the LoCoMo arms — which always carry a semantic
    // leg, so every record is admitted — are the only place its value can be read off.
    const store = await build();
    const on = await store.search({
      scopes: ["workspace"],
      workspaceId: "w",
      text: QUERY,
      retrieval: { lexicalAssociation: true, associationAnchors: 1, associationPeriod: 3 },
      limit: 50
    });
    expect(on.some((r) => r.record.content.includes("from Paris"))).toBe(false);
    expect(on.every((r) => r.association === undefined)).toBe(true);
  });
});
