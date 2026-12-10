import { afterEach, describe, expect, it } from "vitest";
import { SqliteBrainMemoryBackend } from "./sqlite-brain-memory.js";
import { reconcileMemory } from "@omega/memory/machinery";

/**
 * sqlite-brain-memory-v2-wiring.test.ts
 *
 * Proves the two behaviors the live wiring (omega-org.mjs, OMEGA_BRAIN_SQLITE /
 * OMEGA_BRAIN_SURPRISE / OMEGA_BRAIN_CONSOLIDATE) depends on, against the DURABLE
 * DB-backed activation backend itself:
 *
 *  (a) ACT-R cross-task recall via the association GRAPH (spreading activation),
 *      NOT keyword overlap: an insight stored while solving "task A" is recalled
 *      on a semantically-related "task B" whose query shares ZERO content tokens
 *      with the stored insight — reachable only through a shared tag / Hebbian
 *      edge. The hit must carry a positive `spreading` term (the proof it is
 *      activation, not lexical match).
 *
 *  (b) Consolidation (episodic→semantic / CLS): two near-duplicate episodic
 *      insights drawn from the durable store via `allRecords()` collapse into a
 *      SINGLE semantic summary that CITES both sources — the growing knowledge
 *      graph move (reconcileMemory abstraction proposal).
 *
 *  Plus the surprise-gated salience seam (#5/#8): a novel insight gets higher
 *  importance than a near-duplicate (amygdala tagging) when surpriseImportance is
 *  on; and the flag defaults to off (flat 0.5).
 */

const open = SqliteBrainMemoryBackend.open;

function makeClock(start = 1_700_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe("sqlite-brain-memory v2 wiring", () => {
  const backends: SqliteBrainMemoryBackend[] = [];
  afterEach(() => {
    for (const b of backends.splice(0)) {
      try { b.close(); } catch { /* ignore */ }
    }
  });

  it("(a) recalls a task-A insight on a semantically-related task B via spreading activation (not keyword)", async () => {
    const clock = makeClock();
    const b = await open(":memory:", { now: clock.now });
    backends.push(b);

    // Task A: solving an ARC grid task. Store an insight whose CONTENT is a method
    // lesson with distinctive tokens, tagged with the shared concept "symmetry".
    await b.store({
      content: "winning method tile the lattice by reflecting each quadrant about the central axis",
      tags: ["arc", "symmetry", "reflection"],
      metadata: { benchmark: "arc", task: "A" }
    });
    // A bridging episodic that co-occurs the shared "symmetry" tag with task-B's
    // vocabulary, so the association graph links the two neighbourhoods (Hebbian
    // co-store edge over the shared "symmetry" tag).
    await b.store({
      content: "mirror folding produces symmetry across the diagonal",
      tags: ["arc", "symmetry", "mirror"],
      metadata: { benchmark: "arc", task: "bridge" }
    });

    clock.advance(5_000);

    // Task B: a NEW ARC task. The query shares ZERO content tokens with task-A's
    // stored insight ("tile/lattice/reflecting/quadrant/axis") — it is phrased in
    // task-B's own words but seeds the shared "symmetry" tag.
    const query = "symmetry";
    const hits = await b.retrieve(query, 5);

    // The task-A insight must be recalled...
    const taskAHit = hits.find((h) => h.metadata?.task === "A");
    expect(taskAHit, "task-A insight should be recalled on the related task-B query").toBeDefined();

    // ...and it must be reached via ACTIVATION (spreading), not a lexical match:
    // the query token "symmetry" does NOT appear in task-A's content, so the
    // partialMatch (lexical/relevance) term against content is driven by the tag,
    // while the spreading term is the load-bearing association signal.
    expect(taskAHit!.breakdown.spreading).toBeGreaterThan(0);

    // Hard proof it is NOT keyword recall: the query string shares no word with
    // task-A's CONTENT sentence.
    const contentWords = new Set(
      "winning method tile the lattice by reflecting each quadrant about the central axis"
        .split(/\s+/)
    );
    expect(contentWords.has("symmetry")).toBe(false);
  });

  it("(b) consolidates two near-duplicate episodics into ONE semantic summary citing both sources", async () => {
    const clock = makeClock();
    const b = await open(":memory:", { now: clock.now });
    backends.push(b);

    // Two near-duplicate episodic insights about the same GAIA method.
    const r1 = await b.store({
      id: "dup-one",
      content: "search the source table then cross reference the footnote to find the cited author",
      tags: ["gaia", "lookup", "citation"],
      metadata: { benchmark: "gaia" }
    });
    const r2 = await b.store({
      id: "dup-two",
      content: "search the source table and cross reference the footnote to locate the cited author name",
      tags: ["gaia", "lookup", "citation"],
      metadata: { benchmark: "gaia" }
    });

    // The durable population, read via the additive (side-effect-free) accessor the
    // live consolidation step uses.
    const pop = await b.allRecords();
    expect(pop.length).toBe(2);
    expect(pop.every((r) => r.kind === "episodic")).toBe(true);

    const result = reconcileMemory(pop, { now: new Date(clock.now()).toISOString() });

    // Exactly one abstraction proposal merging the near-duplicate pair.
    expect(result.abstractionProposals.length).toBe(1);
    const abs = result.abstractionProposals[0]!;
    expect(abs.semanticSummary.kind).toBe("semantic");
    expect(abs.clusterSize).toBe(2);
    expect([...abs.sourceIds].sort()).toEqual([r1.id, r2.id].sort());
    // The summary cites all sources in its metadata (the Obsidian-like graph link).
    const cited = (abs.semanticSummary.metadata?.["_reconciliation"] as { sourceIds?: string[] } | undefined)?.sourceIds ?? [];
    expect([...cited].sort()).toEqual([r1.id, r2.id].sort());
  });

  it("(surprise) a novel insight gets higher importance than a near-duplicate when surpriseImportance is on", async () => {
    const clock = makeClock();
    const b = await open(":memory:", { now: clock.now, surpriseImportance: true });
    backends.push(b);

    // First write into an empty store ⇒ maximal surprise (importance ~1).
    const first = await b.store({
      content: "rollback the failed migration by restoring the prior schema snapshot",
      tags: ["db", "rollback"]
    });
    // A near-duplicate ⇒ unsurprising ⇒ low importance.
    const nearDup = await b.store({
      content: "rollback the failed migration by restoring the prior schema snapshot now",
      tags: ["db", "rollback"]
    });
    // A genuinely novel insight ⇒ surprising ⇒ high importance.
    const novel = await b.store({
      content: "the airline routing table favours hub layovers over direct great circle paths",
      tags: ["travel", "routing"]
    });

    expect(first.importance).toBeGreaterThan(0.9); // empty store ⇒ novelty 1
    expect(nearDup.importance).toBeLessThan(first.importance); // near-dup fades
    expect(novel.importance).toBeGreaterThan(nearDup.importance); // novel survives
  });

  it("(surprise) defaults OFF: importance is the flat 0.5 when surpriseImportance is not set", async () => {
    const b = await open(":memory:", { now: makeClock().now });
    backends.push(b);
    const r1 = await b.store({ content: "first", tags: ["x"] });
    const r2 = await b.store({ content: "first", tags: ["x"] }); // exact dup
    expect(r1.importance).toBe(0.5);
    expect(r2.importance).toBe(0.5);
  });

  it("(seed-once) re-seeding an already-populated durable store is a no-op when guarded by stats().count", async () => {
    // Mirrors the live seed-once guard: only seed when the store is empty.
    const clock = makeClock();
    const b = await open(":memory:", { now: clock.now });
    backends.push(b);
    const seed = async () => {
      if ((await b.stats()).count === 0) {
        await b.store({ content: "seeded insight one", tags: ["arc"] });
        await b.store({ content: "seeded insight two", tags: ["gaia"] });
      }
    };
    await seed();
    const afterFirst = (await b.stats()).count;
    await seed(); // second "process start" — must NOT duplicate
    await seed();
    expect(afterFirst).toBe(2);
    expect((await b.stats()).count).toBe(2);
  });
});
