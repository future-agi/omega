import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "./stores/memory.js";
import {
  DEFAULT_MEMORY_GIST_ANCHORS,
  DEFAULT_MEMORY_GIST_CUTOFF,
  DEFAULT_MEMORY_GIST_MARGIN,
  DEFAULT_MEMORY_GIST_RESCUE,
  MEMORY_GIST_FUNCTION_WORDS,
  deriveMemoryGistTrace,
  memoryGistScoreOf,
  memoryGistTextOf,
  promoteGistRescueRanking
} from "./memory-gist.js";
import type { MemoryEmbedder } from "./embedding.js";
import type { MemoryRecordInput } from "./types.js";

/**
 * GIST TRACES — the tests that decide whether a record's meaning-form may carry it into the head.
 *
 * Three blocks on the same split as reply promotion's tests: the DERIVATION (the deterministic gist
 * is a pure function and its properties — speaker kept, function words dropped, negation kept,
 * order preserved — are assertable exactly), the ALGEBRA on the pure rescue law (permutation,
 * rank-1, cutoff, margin, budget), and the WIRING through the real store with a deterministic
 * embedder, because a law that is correct in isolation and wired to the wrong vectors is
 * indistinguishable from one that rescues at random.
 */

describe("deriveMemoryGistTrace: the derivation", () => {
  it("keeps the speaker, drops function words, preserves first-occurrence order", () => {
    expect(deriveMemoryGistTrace("Caroline: I went to a LGBTQ support group yesterday and it was so powerful.")).toBe(
      "caroline went lgbtq support group yesterday powerful"
    );
  });

  it("keeps negation — a gist that loses negation inverts meaning", () => {
    expect(deriveMemoryGistTrace("Melanie: I have never been to Paris, not once.")).toBe(
      "melanie never paris not once"
    );
    expect(MEMORY_GIST_FUNCTION_WORDS.has("never")).toBe(false);
    expect(MEMORY_GIST_FUNCTION_WORDS.has("not")).toBe(false);
    expect(MEMORY_GIST_FUNCTION_WORDS.has("no")).toBe(false);
  });

  it("deduplicates repeated content tokens — repetition is surface, not meaning", () => {
    expect(deriveMemoryGistTrace("Joanna: The movie, the movie, the MOVIE was great — great, honestly.")).toBe(
      "joanna movie great honestly"
    );
  });

  it("does not read a URL scheme as a speaker", () => {
    // `down` is dropped as a particle — an honest closed-class collision (the particle and the
    // predicate share a surface form); the list stays fixed rather than growing per-sense carve-outs.
    expect(deriveMemoryGistTrace("https://example.com/path is down")).toBe("https example com path");
  });

  it("returns the empty trace when nothing survives — the honest gist of small talk is nothing", () => {
    expect(deriveMemoryGistTrace("How have you been?")).toBe("");
  });

  it("is deterministic: no clock, no randomness — the same content yields the same trace", () => {
    const content = "Nate: My gaming buddies and I won the tournament in Tokyo last March!";
    expect(deriveMemoryGistTrace(content)).toBe(deriveMemoryGistTrace(content));
  });
});

describe("memoryGistTextOf: the source", () => {
  it("prefers an authored metadata.gist — the model-may-only-add channel", () => {
    const text = memoryGistTextOf({
      content: "Caroline: I went camping.",
      tags: [],
      metadata: { gist: "caroline camping yosemite kids" }
    });
    expect(text).toBe("caroline camping yosemite kids");
  });

  it("falls back to the derivation when the authored gist is blank, and mirrors the embedding text's tags", () => {
    expect(memoryGistTextOf({ content: "Caroline: I went camping.", tags: [], metadata: { gist: "   " } })).toBe(
      "caroline went camping"
    );
    // Tags join the derivation input exactly as they join `memoryRecordEmbeddingText` — the two
    // traces compress the same surface.
    expect(memoryGistTextOf({ content: "Caroline: I went camping.", tags: ["project-yosemite"] })).toBe(
      "caroline went camping project yosemite"
    );
  });
});

describe("promoteGistRescueRanking: the algebra", () => {
  const candidates = (ids: readonly string[]) => ids.map((id) => ({ id }));
  const scores = (map: Record<string, number | undefined>) => (id: string) => map[id];

  it("splices the best below-cutoff gist match behind rank 1, leaving rank 1 untouched", () => {
    const { ordered, rescues } = promoteGistRescueRanking(
      candidates(["a", "b", "c", "d", "e"]),
      scores({ a: 0.9, b: 0.1, c: 0.2, d: 0.8, e: 0.85 }),
      { anchors: 1, cutoff: 2 }
    );
    expect(ordered.map((entry) => entry.id)).toEqual(["a", "e", "b", "c", "d"]);
    expect(rescues.get("e")).toEqual({ gistScore: 0.85, fromIndex: 4 });
    expect(rescues.size).toBe(1);
  });

  it("is a permutation — nothing introduced, nothing dropped, no duplicates", () => {
    const input = candidates(["a", "b", "c", "d", "e", "f"]);
    const { ordered } = promoteGistRescueRanking(input, scores({ d: 0.9, e: 0.8, f: 0.7 }), {
      anchors: 3,
      cutoff: 2
    });
    expect([...ordered].map((entry) => entry.id).sort()).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(new Set(ordered.map((entry) => entry.id)).size).toBe(6);
  });

  it("hands anchor N the N-th best rescue — one shared best-first list, budget spent only on splices", () => {
    const { ordered } = promoteGistRescueRanking(
      candidates(["a", "b", "c", "d", "e"]),
      scores({ c: 0.5, d: 0.9, e: 0.7 }),
      { anchors: 2, cutoff: 2 }
    );
    // d (0.9) behind anchor a; e (0.7) behind anchor b, which itself moved down one.
    expect(ordered.map((entry) => entry.id)).toEqual(["a", "d", "b", "e", "c"]);
  });

  it("refuses a record with no gist score — an absent meaning-form cannot rescue", () => {
    const { ordered, rescues } = promoteGistRescueRanking(
      candidates(["a", "b", "c", "d"]),
      scores({ d: undefined, c: undefined }),
      { anchors: 1, cutoff: 2 }
    );
    expect(ordered.map((entry) => entry.id)).toEqual(["a", "b", "c", "d"]);
    expect(rescues.size).toBe(0);
  });

  it("is the identity when the list does not reach past the cutoff", () => {
    const { ordered, rescues } = promoteGistRescueRanking(candidates(["a", "b"]), scores({ a: 1, b: 1 }), {
      anchors: 1,
      cutoff: 10
    });
    expect(ordered.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(rescues.size).toBe(0);
  });

  it("under margin, rescues only past the weakest head gist — and fail-closed when no head has one", () => {
    const gated = promoteGistRescueRanking(
      candidates(["a", "b", "c", "d"]),
      scores({ a: 0.6, b: 0.4, c: 0.5, d: 0.39 }),
      { anchors: 2, cutoff: 2, margin: true }
    );
    // Head floor is 0.4 (b). c (0.5) clears it; d (0.39) does not.
    expect(gated.ordered.map((entry) => entry.id)).toEqual(["a", "c", "b", "d"]);
    expect(gated.rescues.size).toBe(1);
    const closed = promoteGistRescueRanking(
      candidates(["a", "b", "c"]),
      scores({ c: 0.99 }),
      { anchors: 1, cutoff: 2, margin: true }
    );
    expect(closed.ordered.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
    expect(closed.rescues.size).toBe(0);
  });

  it("keeps the verbatim order between gist ties — the sort is stable over the input order", () => {
    const { ordered } = promoteGistRescueRanking(
      candidates(["a", "b", "c", "d"]),
      scores({ c: 0.7, d: 0.7 }),
      { anchors: 1, cutoff: 2 }
    );
    expect(ordered.map((entry) => entry.id)).toEqual(["a", "c", "b", "d"]);
  });

  it("ships off, with the bounded-tax budget and the k10 cutoff the measured defect names", () => {
    expect(DEFAULT_MEMORY_GIST_RESCUE).toBe(false);
    expect(DEFAULT_MEMORY_GIST_ANCHORS).toBe(1);
    expect(DEFAULT_MEMORY_GIST_CUTOFF).toBe(10);
    expect(DEFAULT_MEMORY_GIST_MARGIN).toBe(false);
  });
});

describe("promoteGistRescueRanking: the wiring", () => {
  /**
   * A deterministic embedder keyed by exact text. Query and document sides are distinguishable
   * through the vectors themselves; unknown texts get an orthogonal filler vector so a dictionary
   * miss can never fake a match. `calls` records every (kind, text) so the tests can assert what
   * the gist path embeds — and what the flag-off path does NOT.
   */
  const fakeEmbedder = (dictionary: Record<string, readonly number[]>) => {
    const calls: { kind: string | undefined; text: string }[] = [];
    const embedder: MemoryEmbedder = {
      id: "fake-gist-test",
      dimensions: 3,
      embed: async (text, kind) => {
        calls.push({ kind, text });
        return [...(dictionary[text] ?? [0, 0, 1])];
      },
      embedMany: async (texts, kind) => {
        return texts.map((text) => {
          calls.push({ kind, text });
          return { vector: [...(dictionary[text] ?? [0, 0, 1])] };
        });
      }
    };
    return { embedder, calls };
  };

  const put = (content: string): MemoryRecordInput => ({
    scope: "workspace",
    workspaceId: "w",
    content,
    tags: [],
    importance: 0.5
  });
  const query = (text: string, retrieval: Record<string, unknown>) => ({
    scopes: ["workspace" as const],
    workspaceId: "w",
    text,
    retrieval
  });

  /**
   * The measured shape, in miniature: three filler turns share lexical mass with the query, the
   * gold turn shares none — its verbatim vector is also unremarkable — but its GIST trace matches
   * the query's meaning. Only the rescue can put it in the head.
   */
  const goldContent = "Angela: Rex, our golden retriever, finally learned the recall whistle.";
  const fillers = [
    "Bruno: The training schedule for the marathon starts on Monday.",
    "Bruno: Training plans and schedules are what I think about all day.",
    "Bruno: My training schedule is the plan I follow every Monday."
  ];
  const ask = "What is the training schedule plan?";
  const dictionary: Record<string, readonly number[]> = {
    [ask]: [1, 0, 0],
    // Verbatim documents: fillers well aligned with the query; the gold's verbatim vector carries
    // only a sliver of alignment — enough to be ADMITTED (the additive law admits on score > 0),
    // nowhere near enough to reach the head.
    [goldContent]: [0.1, 0.99, 0],
    [fillers[0] as string]: [0.6, 0.8, 0],
    [fillers[1] as string]: [0.6, 0.8, 0],
    [fillers[2] as string]: [0.6, 0.8, 0],
    // Gist documents: only the gold's gist aligns with the query.
    [deriveMemoryGistTrace(goldContent)]: [1, 0, 0],
    [deriveMemoryGistTrace(fillers[0] as string)]: [0, 1, 0],
    [deriveMemoryGistTrace(fillers[1] as string)]: [0, 1, 0],
    [deriveMemoryGistTrace(fillers[2] as string)]: [0, 1, 0]
  };

  const seed = async (store: InMemoryMemoryStore) => {
    for (const filler of fillers) {
      await store.put(put(filler));
    }
    await store.put(put(goldContent));
  };

  it("rescues the buried record into the head and stamps why; rank 1 is bit-identical", async () => {
    const { embedder } = fakeEmbedder(dictionary);
    const store = new InMemoryMemoryStore({ embedder });
    await seed(store);
    const off = await store.search(query(ask, { mode: "hybrid" }));
    const goldRankOff = off.findIndex((result) => result.record.content === goldContent);
    expect(goldRankOff).toBe(3);
    const on = await store.search(query(ask, { mode: "hybrid", gistRescue: true, gistAnchors: 1, gistCutoff: 2 }));
    expect(on[0]?.record.id).toBe(off[0]?.record.id);
    expect(on[1]?.record.content).toBe(goldContent);
    expect(on[1]?.gist?.fromIndex).toBe(3);
    expect(on[1]?.gist?.gistScore).toBeCloseTo(1, 6);
    expect(on[0]?.gist).toBeUndefined();
    // Permutation: same multiset either way.
    expect([...on].map((result) => result.record.id).sort()).toEqual([...off].map((result) => result.record.id).sort());
  });

  it("is score-neutral when off — `false` and absent produce the identical order and embed NO gist text", async () => {
    const { embedder, calls } = fakeEmbedder(dictionary);
    const store = new InMemoryMemoryStore({ embedder });
    await seed(store);
    const absent = await store.search(query(ask, { mode: "hybrid" }));
    const explicit = await store.search(query(ask, { mode: "hybrid", gistRescue: false }));
    expect(explicit.map((result) => result.record.id)).toEqual(absent.map((result) => result.record.id));
    expect(explicit.every((result) => result.gist === undefined)).toBe(true);
    const gistTexts = [goldContent, ...fillers].map((content) => deriveMemoryGistTrace(content));
    expect(calls.filter((call) => gistTexts.includes(call.text)).length).toBe(0);
  });

  it("embeds the gist as its OWN document — document task type, one text per record, cached across searches", async () => {
    const { embedder, calls } = fakeEmbedder(dictionary);
    const store = new InMemoryMemoryStore({ embedder });
    await seed(store);
    const retrieval = { mode: "hybrid", gistRescue: true, gistCutoff: 2 };
    await store.search(query(ask, retrieval));
    const gistTexts = new Set([goldContent, ...fillers].map((content) => deriveMemoryGistTrace(content)));
    const gistCalls = calls.filter((call) => gistTexts.has(call.text));
    expect(gistCalls.length).toBe(4);
    expect(gistCalls.every((call) => call.kind === "document")).toBe(true);
    await store.search(query(ask, retrieval));
    // The side index serves the second search: no additional gist embeds.
    expect(calls.filter((call) => gistTexts.has(call.text)).length).toBe(4);
  });

  it("stays silently off on a store with no embedder — no meaning-form, no rescue, no throw", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store);
    const on = await store.search(query(ask, { mode: "hybrid", gistRescue: true, gistCutoff: 2 }));
    const off = await store.search(query(ask, { mode: "hybrid" }));
    expect(on.map((result) => result.record.id)).toEqual(off.map((result) => result.record.id));
    expect(on.every((result) => result.gist === undefined)).toBe(true);
  });

  it("is ignored by mode: 'exact' — literal lookup stays literal", async () => {
    const { embedder } = fakeEmbedder(dictionary);
    const store = new InMemoryMemoryStore({ embedder });
    await seed(store);
    const results = await store.search(query("training schedule", { mode: "exact", gistRescue: true }));
    expect(results.every((result) => result.gist === undefined)).toBe(true);
  });

  it("prefers an authored metadata.gist over the derivation on the wired path too", async () => {
    const authored = "rex golden retriever recall whistle";
    const { embedder, calls } = fakeEmbedder({
      ...dictionary,
      [authored]: [1, 0, 0],
      // The verbatim vector of the authored-gist record: admitted, buried.
      ["Angela: He finally got it!"]: [0.1, 0.99, 0]
    });
    const store = new InMemoryMemoryStore({ embedder });
    for (const filler of fillers) {
      await store.put(put(filler));
    }
    await store.put({ ...put("Angela: He finally got it!"), metadata: { gist: authored } });
    const on = await store.search(query(ask, { mode: "hybrid", gistRescue: true, gistCutoff: 2 }));
    expect(on[1]?.record.content).toBe("Angela: He finally got it!");
    expect(calls.some((call) => call.text === authored && call.kind === "document")).toBe(true);
  });
});
