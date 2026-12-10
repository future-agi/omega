import { describe, expect, it } from "vitest";

import {
  createExplainableMemoryStore,
  explainMemoryRecall,
  formatMemoryRecallExplanation,
  MEMORY_EXPLAIN_ARITHMETIC_EPSILON,
  OMEGA_MEMORY_EXPLAIN_PROTOCOL
} from "./memory-explain.js";
import { InMemoryMemoryStore, memoryAdmissionVerdict } from "./stores/memory.js";
import { createProvenanceStampingMemoryStore } from "./memory-provenance.js";
import type { MemoryQuery, MemoryRecord } from "./types.js";
import { withoutGeneratedTokens } from "./testing/strip-generated-tokens.js";

const HYBRID: MemoryQuery["retrieval"] = { mode: "hybrid" };

async function seed(store: InMemoryMemoryStore, records: readonly Partial<MemoryRecord>[]): Promise<MemoryRecord[]> {
  const out: MemoryRecord[] = [];
  for (const record of records) {
    out.push(
      await store.put({
        scope: record.scope ?? "workspace",
        content: record.content ?? "",
        tags: record.tags ?? [],
        importance: record.importance ?? 0.5,
        ...(record.workspaceId !== undefined ? { workspaceId: record.workspaceId } : {}),
        ...(record.orgId !== undefined ? { orgId: record.orgId } : {}),
        ...(record.ownerId !== undefined ? { ownerId: record.ownerId } : {}),
        ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
        ...(record.kind !== undefined ? { kind: record.kind } : {}),
        ...(record.metadata !== undefined ? { metadata: record.metadata } : {})
      })
    );
  }
  return out;
}

describe("memory.explain — the ranking arithmetic", () => {
  it("reconstructs every scoring term so the contributions SUM to the score the ranker reported", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store, [
      { content: "Vendor invoices above 50000 require two approvers", tags: ["policy", "vendor"], importance: 0.9, workspaceId: "ws-1" }
    ]);

    const explanation = await explainMemoryRecall(store, {
      text: "vendor invoices approvers",
      scopes: ["workspace"],
      workspaceId: "ws-1",
      retrieval: HYBRID
    });

    expect(explanation.protocol).toBe(OMEGA_MEMORY_EXPLAIN_PROTOCOL);
    expect(explanation.surfaced).toHaveLength(1);
    const surfaced = explanation.surfaced[0]!;
    // The claim: not "it matched" but the exact arithmetic.
    expect(surfaced.contributions.length).toBeGreaterThan(0);
    const summed = surfaced.contributions.reduce((total, item) => total + item.points, 0);
    expect(Math.abs(summed - surfaced.score)).toBeLessThanOrEqual(MEMORY_EXPLAIN_ARITHMETIC_EPSILON);
    expect(surfaced.arithmeticReconciled).toBe(true);
    expect(explanation.arithmeticReconciled).toBe(true);
    // Each term states raw x weight = points, not a vague "relevance".
    for (const contribution of surfaced.contributions) {
      expect(Math.abs(contribution.raw * contribution.weight - contribution.points)).toBeLessThan(1e-6);
      expect(contribution.explanation.length).toBeGreaterThan(0);
    }
    const keyword = surfaced.contributions.find((item) => item.signal === "keyword");
    expect(keyword?.weight).toBe(1.6);
    expect(keyword?.raw).toBeGreaterThan(0);
  });

  it("reconciles the keyword law too (a different set of terms, same honesty check)", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store, [{ content: "the deploy runbook lives in ops", tags: ["ops"], importance: 0.4, workspaceId: "ws-1" }]);
    const explanation = await explainMemoryRecall(store, {
      text: "deploy runbook",
      scopes: ["workspace"],
      workspaceId: "ws-1",
      retrieval: { mode: "keyword" }
    });
    const surfaced = explanation.surfaced[0]!;
    expect(surfaced.arithmeticReconciled).toBe(true);
    expect(surfaced.contributions.map((item) => item.signal)).toContain("keyword");
    expect(surfaced.contributions.find((item) => item.signal === "keyword")?.weight).toBe(2);
  });

  it("DECLARES a term it cannot name instead of inventing one (unreconciled, not plausible)", async () => {
    const store = new InMemoryMemoryStore();
    const [record] = await seed(store, [{ content: "quarterly close is on the 5th", tags: [], importance: 0.5, workspaceId: "ws-1" }]);
    // A result whose score does not follow from its signals: exactly what a drifted explainer produces.
    const explanation = await explainMemoryRecall(
      store,
      { text: "quarterly close", scopes: ["workspace"], workspaceId: "ws-1", retrieval: HYBRID },
      { results: [{ record: record!, score: 999, signals: { mode: "hybrid", keywordOverlap: 1, weights: { keyword: 1.6 } } }] }
    );
    const surfaced = explanation.surfaced[0]!;
    expect(surfaced.arithmeticReconciled).toBe(false);
    expect(surfaced.unaccountedScore).toBeCloseTo(999 - 1.6, 6);
    expect(explanation.arithmeticReconciled).toBe(false);
  });
});

describe("memory.explain — the admission story", () => {
  it("names the GATE that withheld each record, using the same law recall filters with", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store, [
      { content: "kept: net-45 payment terms", tags: ["terms"], workspaceId: "ws-1", kind: "semantic" },
      { content: "expired: net-30 payment terms", tags: ["terms"], workspaceId: "ws-1", kind: "semantic", metadata: { expiresAt: "2000-01-01T00:00:00.000Z" } },
      { content: "wrong kind: net-60 payment terms", tags: ["terms"], workspaceId: "ws-1", kind: "working" },
      { content: "wrong scope: net-90 payment terms", tags: ["terms"], scope: "session", sessionId: "sess-fixture" }
    ]);

    const query: MemoryQuery = {
      text: "payment terms",
      scopes: ["workspace"],
      workspaceId: "ws-1",
      // The caller's own session: its session record is visible to it, just not in a requested scope.
      sessionId: "sess-fixture",
      kinds: ["semantic"],
      retrieval: HYBRID
    };
    const explanation = await explainMemoryRecall(store, query);

    expect(explanation.storeRecordCount).toBe(4);
    expect(explanation.withheldByGate.expired).toBe(1);
    expect(explanation.withheldByGate.kind_not_requested).toBe(1);
    expect(explanation.withheldByGate.scope_not_requested).toBe(1);
    // Every itemized entry agrees with the shared admission law, record by record.
    for (const entry of explanation.withheld) {
      const record = (await store.list()).find((item) => item.id === entry.recordId)!;
      expect(memoryAdmissionVerdict(record, query).gate).toBe(entry.gate);
    }
  });

  it("FAILS CLOSED: another tenant's withheld record is a COUNT and never an itemized entry", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store, [
      { content: "tenant A secret: the vault code is 8891", tags: ["secret"], scope: "workspace", workspaceId: "ws-A" },
      { content: "tenant B note", tags: [], scope: "workspace", workspaceId: "ws-B" },
      { content: "tenant B expired note", tags: [], scope: "workspace", workspaceId: "ws-B", metadata: { expiresAt: "2000-01-01T00:00:00.000Z" } }
    ]);

    const query: MemoryQuery = { text: "vault code", scopes: ["workspace"], workspaceId: "ws-B", retrieval: HYBRID };
    const explanation = await explainMemoryRecall(store, query);

    const serialized = JSON.stringify(explanation);
    expect(withoutGeneratedTokens(serialized)).not.toContain("8891");
    expect(serialized).not.toContain("ws-A");
    // By default the other tenant's record is not even a count.
    expect(explanation.withheldCrossTenantCount).toBeUndefined();
    expect(explanation.storeRecordCount).toBe(2);
    expect(explanation.withheldByGate.workspace_mismatch ?? explanation.withheldByGate.tenant_identity).toBeUndefined();
    // The operator view counts it under its gate, and still never itemizes it.
    const operator = await explainMemoryRecall(store, query, { includeCrossTenantCounts: true });
    expect(operator.withheldCrossTenantCount).toBe(1);
    expect(operator.withheldByGate.workspace_mismatch ?? operator.withheldByGate.tenant_identity).toBe(1);
    expect(withoutGeneratedTokens(JSON.stringify(operator))).not.toContain("8891");
    expect(explanation.withheld.every((entry) => entry.recordId !== undefined)).toBe(true);
    const tenantARecord = (await store.list()).find((record) => record.workspaceId === "ws-A")!;
    expect(explanation.withheld.map((entry) => entry.recordId)).not.toContain(tenantARecord.id);
  });

  it("never puts record content into a withheld entry, whatever the gate", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store, [
      { content: "SENSITIVE-EXPIRED-STRING", tags: [], workspaceId: "ws-1", metadata: { expiresAt: "2000-01-01T00:00:00.000Z" } },
      { content: "live note", tags: [], workspaceId: "ws-1" }
    ]);
    const explanation = await explainMemoryRecall(store, { text: "note", scopes: ["workspace"], workspaceId: "ws-1", retrieval: HYBRID });
    expect(explanation.withheld).toHaveLength(1);
    expect(JSON.stringify(explanation.withheld)).not.toContain("SENSITIVE-EXPIRED-STRING");
  });
});

describe("memory.explain — provenance and the write chain", () => {
  it("names the writer, the subsystem and the session for a stamped write", async () => {
    const inner = new InMemoryMemoryStore();
    const store = createProvenanceStampingMemoryStore(inner, {
      source: "user",
      writerAgentId: "agent-finance",
      sessionId: "sess-77",
      now: () => "2026-07-28T00:00:00.000Z"
    });
    await store.put({ scope: "workspace", workspaceId: "ws-1", content: "we pay vendors net-45", tags: ["terms"], importance: 0.9 });

    const explanation = await explainMemoryRecall(store, { text: "vendors net-45", scopes: ["workspace"], workspaceId: "ws-1", retrieval: HYBRID });
    const surfaced = explanation.surfaced[0]!;
    expect(surfaced.provenanceMissing).toBe(false);
    expect(surfaced.provenance?.writerAgentId).toBe("agent-finance");
    expect(surfaced.provenance?.sessionId).toBe("sess-77");
    expect(surfaced.provenance?.source).toBe("user");
    expect(explanation.unattributedCount).toBe(0);
    // The store's own operation log is joined in, not reconstructed.
    expect(surfaced.writeChain.length).toBeGreaterThan(0);
    expect(surfaced.writeChain[0]!.kind).toBe("record.put");
  });

  it("reports an UNATTRIBUTED write as a visible hole rather than silently omitting it", async () => {
    const store = new InMemoryMemoryStore();
    await seed(store, [{ content: "someone claims the limit is 500", tags: [], workspaceId: "ws-1" }]);
    const explanation = await explainMemoryRecall(store, { text: "limit 500", scopes: ["workspace"], workspaceId: "ws-1", retrieval: HYBRID });
    expect(explanation.surfaced[0]!.provenanceMissing).toBe(true);
    expect(explanation.unattributedCount).toBe(1);
    expect(formatMemoryRecallExplanation(explanation)).toContain("provenance: NONE");
  });
});

describe("memory.explain — the association hop", () => {
  it("names the bridging entity and the hop count for a record reachable only by association", async () => {
    const store = new InMemoryMemoryStore({ graph: true });
    await seed(store, [
      { content: "Vega Cluster runs the nightly ETL job", tags: [], workspaceId: "ws-1", importance: 0.5 },
      { content: "The nightly ETL job feeds the pricing model", tags: [], workspaceId: "ws-1", importance: 0.5 }
    ]);

    const explanation = await explainMemoryRecall(store, {
      text: "what does Vega Cluster affect",
      scopes: ["workspace"],
      workspaceId: "ws-1",
      retrieval: HYBRID
    });

    const associated = explanation.surfaced.find((item) => item.association !== undefined);
    expect(associated).toBeDefined();
    expect(associated!.association!.viaEntity.length).toBeGreaterThan(0);
    expect(associated!.association!.hops).toBeGreaterThanOrEqual(0);
    expect(associated!.contributions.map((item) => item.signal)).toContain("graph");
    // The graph term is arithmetic like any other term, so the total still reconciles.
    expect(associated!.arithmeticReconciled).toBe(true);
  });
});

describe("memory.explain — the weighted additive legs reconcile at the precision their signals are published", () => {
  // The ranker adds `normalized x weight` at full precision, but publishes `bm25Normalized` /
  // `embeddingCosine` rounded to 6 decimals. Re-multiplying the rounded raw by a weight of 4 (BM25) or
  // 120 (embedding) is off by up to `0.5e-6 x weight`, which a flat 1e-6 tolerance read as an unnamed
  // term: `cat zebra` over this corpus was short by 1.657e-6 on one row and declared unreconciled.
  const CORPUS = ["the cat sat on the mat", "the cat ate the fish", "the cat chased the zebra", "the cat slept", "the zebra grazed"];
  const QUERY: MemoryQuery = { text: "cat zebra", scopes: ["user"], ownerId: "alice", limit: 5 };

  async function seedCorpus(store: InMemoryMemoryStore): Promise<void> {
    for (const content of CORPUS) {
      await store.put({ scope: "user", ownerId: "alice", content, tags: [], importance: 0.5 });
    }
  }

  it("reconciles every row when the BM25 leg contributed", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, embedder: null });
    await seedCorpus(store);
    const explanation = await explainMemoryRecall(store, QUERY);
    // Precondition: the leg actually fired, or this case would pass vacuously.
    expect(explanation.surfaced.some((item) => item.contributions.some((c) => c.signal === "bm25"))).toBe(true);
    expect(
      explanation.surfaced.map((item) => ({ rank: item.rank, unaccounted: item.unaccountedScore, reconciled: item.arithmeticReconciled }))
    ).toEqual(explanation.surfaced.map((item) => ({ rank: item.rank, unaccounted: item.unaccountedScore, reconciled: true })));
    expect(explanation.arithmeticReconciled).toBe(true);
  });

  it("reconciles every row when the embedding leg (weight 120) contributed", async () => {
    // Deterministic toy embedder: letter frequencies, so cosines carry many decimals.
    const embedder = {
      embed(text: string): number[] {
        const vector = new Array<number>(26).fill(0);
        for (const char of text.toLowerCase()) {
          const code = char.charCodeAt(0) - 97;
          if (code >= 0 && code < 26) vector[code] = (vector[code] ?? 0) + 1;
        }
        return vector;
      }
    };
    const store = new InMemoryMemoryStore({ embedder });
    await seedCorpus(store);
    const explanation = await explainMemoryRecall(store, QUERY);
    expect(explanation.surfaced.some((item) => item.contributions.some((c) => c.signal === "embedding" && c.weight === 120))).toBe(true);
    expect(explanation.surfaced.filter((item) => !item.arithmeticReconciled).map((item) => item.unaccountedScore)).toEqual([]);
    expect(explanation.arithmeticReconciled).toBe(true);
  });

  it("still declares a BM25 row whose score is off by more than the signal precision", async () => {
    const store = new InMemoryMemoryStore();
    const [record] = await seed(store, [{ content: "zebra", tags: [], importance: 0.5, workspaceId: "ws-1" }]);
    const signals = { mode: "bm25", bm25Score: 1.2, bm25Normalized: 0.5, bm25Weighted: 2, bm25Weight: 4 };
    const explanation = await explainMemoryRecall(
      store,
      { text: "zebra", scopes: ["workspace"], workspaceId: "ws-1" },
      { results: [{ record: record!, score: 2 + 1e-4, signals }] }
    );
    expect(explanation.surfaced[0]!.arithmeticReconciled).toBe(false);
    expect(explanation.surfaced[0]!.unaccountedScore).toBeCloseTo(1e-4, 9);
  });
});

describe("memory.explain — a rank-fused ranking reconciles against the fused arithmetic (W-028)", () => {
  // With `retrieval.rankFusion` on, the ranker REPLACES the additive total with the fused score and
  // publishes each leg's share in `signals.fusion.legs[].contribution`. Rebuilding the additive terms
  // against a fused score of ~0.05 left about -15 unaccounted on every row, so no fused row reconciled.
  const CORPUS = ["the cat sat on the mat", "the cat ate the fish", "the cat chased the zebra", "the cat slept", "the zebra grazed"];

  async function fusedExplanation(rankFusion: "rrf" | "linear") {
    const store = new InMemoryMemoryStore({ lexical: true, embedder: null });
    for (const content of CORPUS) {
      await store.put({ scope: "user", ownerId: "alice", content, tags: [], importance: 0.5 });
    }
    return explainMemoryRecall(store, { text: "cat zebra", scopes: ["user"], ownerId: "alice", limit: 5, retrieval: { rankFusion } });
  }

  for (const rankFusion of ["rrf", "linear"] as const) {
    it(`reconciles every row under rankFusion "${rankFusion}", one term per fused leg`, async () => {
      const explanation = await fusedExplanation(rankFusion);
      expect(explanation.surfaced.length).toBeGreaterThan(1);
      for (const row of explanation.surfaced) {
        expect({ rank: row.rank, reconciled: row.arithmeticReconciled }).toEqual({ rank: row.rank, reconciled: true });
        // The ranker publishes each share and the fused total at 8 decimals, so the only residue is that
        // rounding: a few 1e-8, never the additive total.
        expect(Math.abs(row.unaccountedScore)).toBeLessThanOrEqual(1e-7);
        // Every term is a fused leg's published share, and the terms are the ONLY arithmetic shown.
        expect(row.contributions.length).toBeGreaterThan(0);
        expect(row.contributions.every((term) => term.signal.startsWith("fusion."))).toBe(true);
        for (const term of row.contributions) {
          expect(term.raw * term.weight).toBeCloseTo(term.points, 9);
        }
      }
      expect(explanation.arithmeticReconciled).toBe(true);
      // The BM25 leg fired, so fusion had more than one leg to fuse.
      expect(explanation.surfaced.some((row) => row.contributions.some((term) => term.signal === "fusion.bm25"))).toBe(true);
    });
  }

  it("leaves an additive ranking's terms unchanged (no fusion signal, no fusion terms)", async () => {
    const store = new InMemoryMemoryStore({ lexical: true, embedder: null });
    for (const content of CORPUS) {
      await store.put({ scope: "user", ownerId: "alice", content, tags: [], importance: 0.5 });
    }
    const explanation = await explainMemoryRecall(store, { text: "cat zebra", scopes: ["user"], ownerId: "alice", limit: 5 });
    expect(explanation.arithmeticReconciled).toBe(true);
    expect(explanation.surfaced.some((row) => row.contributions.some((term) => term.signal === "bm25"))).toBe(true);
    expect(explanation.surfaced.every((row) => row.contributions.every((term) => !term.signal.startsWith("fusion.")))).toBe(true);
  });

  it("still declares a fused row whose score its legs do not add up to", async () => {
    const store = new InMemoryMemoryStore();
    const [record] = await seed(store, [{ content: "zebra", tags: [], importance: 0.5, workspaceId: "ws-1" }]);
    const signals = {
      mode: "hybrid",
      additiveScore: 3.2,
      fusion: { method: "rrf", legs: [{ leg: "lexical", rank: 1, rawScore: 3.2, contribution: 0.01639344 }] }
    };
    const explanation = await explainMemoryRecall(
      store,
      { text: "zebra", scopes: ["workspace"], workspaceId: "ws-1", retrieval: { rankFusion: "rrf" } },
      { results: [{ record: record!, score: 0.03278689, signals }] }
    );
    expect(explanation.surfaced[0]!.arithmeticReconciled).toBe(false);
    expect(explanation.surfaced[0]!.unaccountedScore).toBeCloseTo(0.01639345, 8);
  });
});

describe("memory.explain — the store decorator", () => {
  it("adds explain() and forwards every other method verbatim", async () => {
    const store = createExplainableMemoryStore(new InMemoryMemoryStore());
    await store.put({ scope: "global", content: "global handbook rule", tags: ["handbook"], importance: 0.7 });
    const results = await store.search({ text: "handbook", scopes: ["global"], retrieval: HYBRID });
    expect(results).toHaveLength(1);
    const explanation = await store.explain({ text: "handbook", scopes: ["global"], retrieval: HYBRID });
    expect(explanation.surfaced).toHaveLength(1);
    expect(explanation.surfaced[0]!.arithmeticReconciled).toBe(true);
    // The connector surface survives the proxy.
    expect(typeof (store as unknown as { listOperations?: unknown }).listOperations).toBe("function");
  });
});
