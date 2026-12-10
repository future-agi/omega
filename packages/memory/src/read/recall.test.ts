/**
 * Semantic recall re-ranking (memory-read): proves the OPTIONAL embedder path is a strict,
 * backward-compatible superset of the decay-only pack.
 *
 *  - With an embedder + a query, a highly-RELEVANT-but-OLDER memory ranks ABOVE a
 *    fresher-but-irrelevant one (semantic relevance overtakes freshness).
 *  - With NO embedder (or NO query), the pack is BYTE-IDENTICAL to the decay-only `packContext`.
 */

import { describe, expect, it } from "vitest";

import type { MemoryEmbedder } from "../embedding.js";
import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog, type MemoryEvent, type MemoryEventLog } from "../event-log/index.js";
import { packContext } from "./packer.js";
import { packContextWithRecall } from "./recall.js";

// --- fixtures --------------------------------------------------------------

const NOW = "2026-07-02T00:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;

function daysAgo(days: number): string {
  return new Date(Date.parse(NOW) - days * DAY_MS).toISOString();
}

function scope(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });
}

function producer() {
  return { id: "worker-1", source: "learning" as const, agentId: "a1" };
}

function appendClaim(log: MemoryEventLog, text: string, recordedAt: string): MemoryEvent {
  return log.append({ kind: "claim", scope: scope(), producer: producer(), recordedAt, content: { text } });
}

/**
 * A deterministic keyword embedder over a fixed vocabulary: a text maps to a 0/1 presence vector.
 * The k8s memory and the recipe memory land in DISJOINT subspaces, so cosine cleanly separates them
 * (relevant ≈ 1, irrelevant = 0) — no network, fully reproducible.
 */
const VOCAB = ["kubernetes", "pod", "crash", "banana", "bread", "recipe", "sugar"] as const;
function keywordEmbedder(): MemoryEmbedder {
  return {
    id: "keyword-test",
    embed(text: string): number[] {
      const lower = text.toLowerCase();
      return VOCAB.map((word) => (lower.includes(word) ? 1 : 0));
    }
  };
}

const RELEVANT_OLD = "kubernetes pod crash loop remediation runbook";
const IRRELEVANT_FRESH = "banana bread recipe with extra sugar";
const QUERY = "why does my kubernetes pod crash";

/** Build a two-memory log: a relevant-but-30-days-old claim and a fresh-but-irrelevant one. */
function twoMemoryLog(): { log: MemoryEventLog; oldId: string; freshId: string; candidates: readonly MemoryEvent[] } {
  const log = createMemoryEventLog();
  const old = appendClaim(log, RELEVANT_OLD, daysAgo(30));
  const fresh = appendClaim(log, IRRELEVANT_FRESH, daysAgo(0));
  return { log, oldId: old.id, freshId: fresh.id, candidates: [old, fresh] };
}

// --- tests -----------------------------------------------------------------

describe("packContextWithRecall — semantic re-ranking", () => {
  it("ranks a relevant-but-older memory ABOVE a fresher-but-irrelevant one when embedder+query present", async () => {
    const { log, oldId, freshId, candidates } = twoMemoryLog();

    // Baseline: decay-only puts the FRESH (irrelevant) memory first.
    const decayOnly = packContext(candidates, { tokenBudget: 10_000, now: NOW, log });
    expect(decayOnly.items.map((i) => i.citation.eventId)).toEqual([freshId, oldId]);

    // Semantic: the OLDER but relevant memory now wins.
    const semantic = await packContextWithRecall(candidates, {
      tokenBudget: 10_000,
      now: NOW,
      log,
      embedder: keywordEmbedder(),
      query: QUERY
    });
    expect(semantic.items.map((i) => i.citation.eventId)).toEqual([oldId, freshId]);
    // Same items, same drops — only the ORDER changed (nothing pretends to filter).
    expect(semantic.items).toHaveLength(2);
    expect(semantic.dropped).toEqual([]);
  });

  it("packs identical CONTENT to decay-only packContext when NO embedder is supplied, and names the law", async () => {
    // The pack's CONTENT is the backward-compatibility claim; the named law is a statement ABOUT the
    // pack that the raw packer cannot make. Since the retrieval law defaults to `"auto"`, every recall
    // carrying a query reports which law was selected — so the two are asserted separately rather than
    // conflated into one `JSON.stringify`, which would report "the ranking moved" for a label.
    const { log, candidates } = twoMemoryLog();
    const options = { tokenBudget: 10_000, now: NOW, log } as const;

    const baseline = packContext(candidates, options);
    const viaRecall = await packContextWithRecall(candidates, { ...options, query: QUERY });
    const { strategy, ...content } = viaRecall;

    expect(JSON.stringify(content)).toBe(JSON.stringify(baseline));
    expect(strategy?.selection).toBe("auto");
    expect(strategy?.strategy).toBeDefined();
  });

  it("is byte-identical — label included — to decay-only packContext when the law is switched OFF", async () => {
    const { log, candidates } = twoMemoryLog();
    const options = { tokenBudget: 10_000, now: NOW, log } as const;

    const baseline = packContext(candidates, options);
    const off = await packContextWithRecall(candidates, { ...options, query: QUERY, strategy: "off" });

    expect(JSON.stringify(off)).toBe(JSON.stringify(baseline));
    expect(Object.keys(off)).not.toContain("strategy");
  });

  it("names NO law when there is no query to classify — an unselected pack is not labelled", async () => {
    // The classifier reads WORDS. A recall with no query has no shape, so stamping one would be a
    // confident label on a selection that never happened. Absent is the honest answer.
    const { log, candidates } = twoMemoryLog();
    const packed = await packContextWithRecall(candidates, { tokenBudget: 10_000, now: NOW, log });
    expect(packed.strategy).toBeUndefined();
  });

  it("is byte-identical to decay-only packContext when an embedder is present but the query is empty", async () => {
    const { log, candidates } = twoMemoryLog();
    const options = { tokenBudget: 10_000, now: NOW, log } as const;

    const baseline = packContext(candidates, options);
    const emptyQuery = await packContextWithRecall(candidates, { ...options, embedder: keywordEmbedder(), query: "   " });

    expect(JSON.stringify(emptyQuery)).toBe(JSON.stringify(baseline));
  });

  it("leaves decay order unchanged when the query is relevant to NEITHER memory (cosine 0 for both)", async () => {
    const { log, oldId, freshId, candidates } = twoMemoryLog();

    const semantic = await packContextWithRecall(candidates, {
      tokenBudget: 10_000,
      now: NOW,
      log,
      embedder: keywordEmbedder(),
      query: "unrelated vocabulary term"
    });

    // Both cosines are 0 → additive boost is 0 → the decay ordering (fresh first) is preserved.
    expect(semantic.items.map((i) => i.citation.eventId)).toEqual([freshId, oldId]);
  });
});
