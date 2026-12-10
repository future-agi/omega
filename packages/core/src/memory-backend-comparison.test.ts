/**
 * memory-backend-comparison.test.ts — an HONEST, axis-specific MEASUREMENT of the mission claim "brain-memory beats
 * BM25/RAG", using the shipped pluggable backends behind one interface. Deterministic; no rigged/hand-favorable corpus.
 *
 * HONEST FINDING (and it matches memory-backend.ts's OWN header — "brain-inspired memory does NOT replace
 * lexical/dense"): on pure term-overlap BM25 wins or ties — brain has NO advantage there. Brain's real, narrow edge
 * is the ACT-R recency + frequency-of-use axes that BM25 (and dense vectors) are STRUCTURALLY BLIND to. This suite
 * asserts BOTH directions — including the no-advantage case — so it is falsifiable and the claim is recorded
 * accurately (axis-specific), not as marketing. "Beats BM25/RAG" is TRUE only on the brain-relevant axes.
 */
import { describe, expect, it } from "vitest";
import { Bm25MemoryBackend } from "@omega/memory/machinery";
import { BrainMemoryBackend } from "./brain-memory.js";

describe("brain-memory vs BM25 — measured, not asserted (the 'beats BM25/RAG' claim)", () => {
  it("LEXICAL term-overlap: BM25 nails the exact-token doc — brain claims NO superiority on this axis (honest)", async () => {
    const docs = [
      { id: "exact", content: "stack trace mentions NullPointerException at line 42" },
      { id: "near", content: "the program crashed with a fatal runtime error" }
    ];
    const bm25 = new Bm25MemoryBackend();
    const brain = new BrainMemoryBackend();
    for (const d of docs) { await bm25.store(d); await brain.store(d); }
    const q = "NullPointerException line 42";
    // BM25 is the right tool for single-hop exact-token recall, and it gets it right.
    expect((await bm25.retrieve(q, 5))[0]!.id).toBe("exact");
    // Brain ENCLOSES a lexical relevance term, so it also surfaces "exact" — it MATCHES, it does not BEAT BM25 here.
    // We deliberately make no claim of brain superiority on the lexical axis; that would be false.
    expect((await brain.retrieve(q, 5))[0]!.id).toBe("exact");
  });

  it("RECENCY axis (ACT-R): among lexically-IDENTICAL memories brain prefers the recently-EXPERIENCED one; BM25 is recency-BLIND", async () => {
    // FINDING (a prior version of this test caught it): recency is driven by the actual store/use-event time on the
    // clock — NOT by a claimed `createdAt` field. So we advance the clock between stores to make "fresh" genuinely
    // more recently experienced. Identical content ⇒ identical lexical relevance ⇒ recency is the ONLY signal.
    const content = "the deploy step reads the staging database password";
    let nowMs = Date.parse("2026-05-01T00:00:00.000Z");
    const brain = new BrainMemoryBackend({ now: () => nowMs });
    const bm25 = new Bm25MemoryBackend();
    await brain.store({ id: "stale", content }); await bm25.store({ id: "stale", content }); // experienced long ago
    nowMs = Date.parse("2026-06-21T00:00:00.000Z");
    await brain.store({ id: "fresh", content }); await bm25.store({ id: "fresh", content }); // experienced recently
    nowMs = Date.parse("2026-06-22T12:00:00.000Z"); // retrieve "now"
    const q = "staging database password";

    const b = await bm25.retrieve(q, 5);
    const bScore = (id: string) => b.find((h) => h.id === id)!.score;
    // BM25 sees identical content ⇒ identical score ⇒ it CANNOT distinguish the fresh memory from the stale one.
    expect(bScore("fresh")).toBeCloseTo(bScore("stale"));

    const br = await brain.retrieve(q, 5);
    const brScore = (id: string) => br.find((h) => h.id === id)!.score;
    // Brain's ACT-R base-level (recency × frequency, power-law decay) breaks the tie toward the recent memory.
    expect(br[0]!.id).toBe("fresh");
    expect(brScore("fresh")).toBeGreaterThan(brScore("stale"));
    // ...and the advantage is attributable to the recency (base-level) term, not lexical overlap (diagnostic honesty):
    expect(br.find((h) => h.id === "fresh")!.breakdown.baseLevel ?? 0).toBeGreaterThan(0);
  });

  it("FREQUENCY-of-use (testing effect): a reinforced memory outranks an equally-relevant unused one; BM25 unaffected", async () => {
    const docs = [
      { id: "used", content: "the api gateway rate limit is one thousand requests per minute" },
      { id: "unused", content: "the api gateway rate limit is one thousand requests per minute" }
    ];
    const bm25 = new Bm25MemoryBackend();
    const brain = new BrainMemoryBackend();
    for (const d of docs) { await bm25.store(d); await brain.store(d); }
    const q = "api gateway rate limit";

    await brain.reinforce("used"); // confirmed-useful recall — BM25 has no such channel
    expect((await brain.retrieve(q, 5))[0]!.id).toBe("used");

    const b = await bm25.retrieve(q, 5);
    const bScore = (id: string) => b.find((h) => h.id === id)!.score;
    expect(bScore("used")).toBeCloseTo(bScore("unused")); // BM25 is frequency-of-USE blind
  });
});
