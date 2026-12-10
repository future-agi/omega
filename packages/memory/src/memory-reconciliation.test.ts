/**
 * memory-reconciliation.test.ts
 *
 * Falsifiable controls per spec:
 *
 * A. ABSTRACTION
 *    - Several related episodic memories → at least one AbstractionProposal
 *      whose semanticSummary.kind === "semantic" and sourceIds lists all
 *      cluster members.
 *
 * B. CONTRADICTION RESOLUTION
 *    - Two memories linked via a contradictsPeerId signal → exactly one
 *      ContradictionResolutionProposal; the more reliable/recent wins; the
 *      flagged record is NOT deleted (only annotated).
 *    - Tie-breaking: equal reliability + equal updatedAt → lexicographically
 *      smaller id is kept (strict determinism).
 *
 * C. RE-WEIGHTING
 *    - A frequently-recalled memory (recallCount ≥ threshold) → its
 *      reweighting proposal has delta > 0 (strengthen_frequent).
 *    - A trivial/stale memory → its reweighting proposal has delta < 0.
 *
 * D. PROPOSAL INVARIANTS
 *    - Every proposal has applied === false and reversible === true.
 *    - The overall result has applied === false and reversible === true.
 *    - reconcileMemory NEVER mutates the input array.
 *    - Identical inputs + options → identical fingerprint (determinism).
 *
 * E. DEFAULT-OFF / EMPTY INPUT
 *    - Empty input → zero proposals, applied: false, reversible: true.
 *    - A singleton cluster → no abstraction proposal emitted.
 *    - Records with no signals → no contradiction proposals (no false positives).
 */

import { describe, it, expect } from "vitest";
import {
  reconcileMemory,
  OMEGA_MEMORY_RECONCILIATION_PROTOCOL,
  type ReconcileMemoryOptions,
  type MemoryClusterer
} from "./memory-reconciliation.js";
import type { MemoryRecord } from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Deterministic id factory for tests. */
function makeIdFactory(): (prefix: string, index: number) => string {
  return (prefix: string, index: number) => `${prefix}_test_${index}`;
}

const FIXED_NOW = "2026-01-01T00:00:00.000Z";
const OLD_DATE = "2025-01-01T00:00:00.000Z"; // >30 days before FIXED_NOW

function makeRecord(
  partial: Partial<MemoryRecord> & { id: string; content: string }
): MemoryRecord {
  return {
    kind: "episodic",
    scope: "agent",
    tags: [],
    importance: 0.5,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    ...partial
  };
}

/** Base options injected in every test for full determinism. */
const BASE_OPTS: ReconcileMemoryOptions = {
  now: FIXED_NOW,
  idFactory: makeIdFactory()
};

// ---------------------------------------------------------------------------
// A. Abstraction
// ---------------------------------------------------------------------------

describe("reconcileMemory — abstraction", () => {
  it("produces an AbstractionProposal for a cluster of related episodic memories", () => {
    // Three records that share a common tag "python" → high Jaccard overlap.
    const memories: MemoryRecord[] = [
      makeRecord({ id: "e1", content: "python is great for data science", tags: ["python", "data"] }),
      makeRecord({ id: "e2", content: "python supports functional programming", tags: ["python", "programming"] }),
      makeRecord({ id: "e3", content: "python has excellent libraries", tags: ["python", "libraries"] })
    ];

    const result = reconcileMemory(memories, { ...BASE_OPTS, tagSimilarityThreshold: 0.1 });

    expect(result.protocol).toBe(OMEGA_MEMORY_RECONCILIATION_PROTOCOL);
    expect(result.abstractionProposals.length).toBeGreaterThanOrEqual(1);

    const proposal = result.abstractionProposals[0];
    expect(proposal).toBeDefined();
    if (!proposal) return;

    expect(proposal.operation).toBe("abstraction");
    expect(proposal.semanticSummary.kind).toBe("semantic");
    expect(proposal.clusterSize).toBeGreaterThanOrEqual(2);
    // All source ids are cited.
    expect(proposal.sourceIds).toContain("e1");
    expect(proposal.sourceIds).toContain("e2");
    expect(proposal.sourceIds).toContain("e3");
    // Proposal is NOT applied.
    expect(proposal.applied).toBe(false);
    expect(proposal.reversible).toBe(true);
    // Summary id is proposed (not empty).
    expect(proposal.semanticSummary.id).toBeTruthy();
    // Tags are a union of the source tags.
    for (const tag of ["python", "data", "programming", "libraries"]) {
      expect(proposal.semanticSummary.tags).toContain(tag);
    }
  });

  it("does NOT emit an abstraction proposal for a singleton cluster", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "e1", content: "completely unique topic xyz", tags: ["xyz"] }),
      makeRecord({ id: "e2", content: "another unique topic abc", tags: ["abc"] })
    ];
    // minClusterSize=3 → no clusters of size ≥3 → no abstraction proposals.
    const result = reconcileMemory(memories, { ...BASE_OPTS, minClusterSize: 3 });
    expect(result.abstractionProposals).toHaveLength(0);
  });

  it("semantic summary importance is the mean of source importances", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "r1", content: "machine learning intro", tags: ["ml"], importance: 0.6 }),
      makeRecord({ id: "r2", content: "machine learning advanced", tags: ["ml"], importance: 0.8 })
    ];
    const result = reconcileMemory(memories, { ...BASE_OPTS, tagSimilarityThreshold: 0.1 });
    expect(result.abstractionProposals.length).toBeGreaterThanOrEqual(1);
    const proposal = result.abstractionProposals[0];
    if (!proposal) return;
    // Mean of 0.6 and 0.8 = 0.7, clamped to [0, 1].
    expect(proposal.semanticSummary.importance).toBeCloseTo(0.7, 2);
  });

  it("semantic summary has reconciliation provenance in metadata", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "p1", content: "typescript is typed javascript", tags: ["typescript"] }),
      makeRecord({ id: "p2", content: "typescript enables static analysis", tags: ["typescript"] })
    ];
    const result = reconcileMemory(memories, { ...BASE_OPTS, tagSimilarityThreshold: 0.1 });
    const proposal = result.abstractionProposals[0];
    if (!proposal) return;
    const meta = proposal.semanticSummary.metadata;
    expect(meta).toBeDefined();
    expect((meta as Record<string, unknown>)["_reconciliation"]).toBeDefined();
    const rec = (meta as Record<string, unknown>)["_reconciliation"] as Record<string, unknown>;
    expect(rec["protocol"]).toBe(OMEGA_MEMORY_RECONCILIATION_PROTOCOL);
    expect(rec["sourceIds"]).toContain("p1");
    expect(rec["sourceIds"]).toContain("p2");
  });

  it("uses an injected custom clusterer", () => {
    // Custom clusterer that groups the first two records together.
    const customClusterer: MemoryClusterer = {
      cluster(records) {
        return [[records[0]!, records[1]!], [records[2]!]];
      }
    };
    const memories: MemoryRecord[] = [
      makeRecord({ id: "c1", content: "aaa", tags: [] }),
      makeRecord({ id: "c2", content: "bbb", tags: [] }),
      makeRecord({ id: "c3", content: "ccc", tags: [] })
    ];
    const result = reconcileMemory(memories, {
      ...BASE_OPTS,
      clusterer: customClusterer
    });
    // Only the pair (c1, c2) forms a cluster of size ≥ 2.
    expect(result.abstractionProposals).toHaveLength(1);
    expect(result.abstractionProposals[0]?.sourceIds).toEqual(["c1", "c2"]);
  });
});

// ---------------------------------------------------------------------------
// B. Contradiction resolution
// ---------------------------------------------------------------------------

describe("reconcileMemory — contradiction resolution", () => {
  it("proposes a resolution favoring the more reliable record", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "x1", content: "the sky is blue", tags: [], importance: 0.9 }),
      makeRecord({ id: "x2", content: "the sky is green", tags: [], importance: 0.3 })
    ];
    const signals = new Map([
      ["x1", { recordId: "x1", contradictsPeerId: "x2", reliabilityScore: 0.9 }],
      ["x2", { recordId: "x2", reliabilityScore: 0.3 }]
    ]);

    const result = reconcileMemory(memories, { ...BASE_OPTS, signals });

    expect(result.contradictionResolutionProposals).toHaveLength(1);
    const p = result.contradictionResolutionProposals[0]!;
    expect(p.operation).toBe("contradiction_resolution");
    expect(p.keepId).toBe("x1"); // more reliable
    expect(p.flagId).toBe("x2"); // flagged, NOT deleted
    expect(p.resolution).toBe("prefer_reliable");
    // The flagged record carries an annotation, not a deletion command.
    expect(p.flagAnnotation.conflict_resolved).toBe(true);
    expect(p.flagAnnotation.resolved_in_favor_of).toBe("x1");
    expect(p.applied).toBe(false);
    expect(p.reversible).toBe(true);
  });

  it("falls back to recency when reliability is equal", () => {
    const older = makeRecord({
      id: "y1",
      content: "claim A",
      tags: [],
      importance: 0.5,
      updatedAt: "2025-06-01T00:00:00.000Z"
    });
    const newer = makeRecord({
      id: "y2",
      content: "claim B (more recent)",
      tags: [],
      importance: 0.5,
      updatedAt: "2025-12-01T00:00:00.000Z"
    });
    const signals = new Map([
      ["y1", { recordId: "y1", contradictsPeerId: "y2", reliabilityScore: 0.5 }],
      ["y2", { recordId: "y2", reliabilityScore: 0.5 }]
    ]);

    const result = reconcileMemory([older, newer], { ...BASE_OPTS, signals });

    expect(result.contradictionResolutionProposals).toHaveLength(1);
    const p = result.contradictionResolutionProposals[0]!;
    expect(p.keepId).toBe("y2"); // more recent
    expect(p.flagId).toBe("y1");
    expect(p.resolution).toBe("prefer_recent");
  });

  it("is deterministic when reliability AND recency are tied (lexicographic fallback)", () => {
    const a = makeRecord({ id: "za", content: "claim A", tags: [], importance: 0.5, updatedAt: FIXED_NOW });
    const b = makeRecord({ id: "zb", content: "claim B", tags: [], importance: 0.5, updatedAt: FIXED_NOW });
    const signals = new Map([
      ["za", { recordId: "za", contradictsPeerId: "zb", reliabilityScore: 0.5 }],
      ["zb", { recordId: "zb", reliabilityScore: 0.5 }]
    ]);

    const r1 = reconcileMemory([a, b], { ...BASE_OPTS, signals });
    const r2 = reconcileMemory([b, a], { ...BASE_OPTS, signals }); // input order reversed

    // Both runs must agree on keepId / flagId.
    expect(r1.contradictionResolutionProposals[0]?.keepId).toBe(
      r2.contradictionResolutionProposals[0]?.keepId
    );
    // Lexicographically smaller id wins.
    expect(r1.contradictionResolutionProposals[0]?.keepId).toBe("za");
  });

  it("detects contradiction from metadata flag (no explicit signal)", () => {
    const memories: MemoryRecord[] = [
      makeRecord({
        id: "m1",
        content: "X is true",
        tags: [],
        metadata: { contradicts: true, contradicts_peer_id: "m2" }
      }),
      makeRecord({ id: "m2", content: "X is false", tags: [] })
    ];
    const result = reconcileMemory(memories, { ...BASE_OPTS });
    expect(result.contradictionResolutionProposals).toHaveLength(1);
    expect(result.contradictionResolutionProposals[0]?.applied).toBe(false);
  });

  it("emits no contradiction proposals for records with no contradiction signals", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "n1", content: "harmless fact 1", tags: [] }),
      makeRecord({ id: "n2", content: "harmless fact 2", tags: [] })
    ];
    const result = reconcileMemory(memories, { ...BASE_OPTS });
    expect(result.contradictionResolutionProposals).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// C. Re-weighting
// ---------------------------------------------------------------------------

describe("reconcileMemory — re-weighting", () => {
  it("strengthens a frequently-recalled memory (delta > 0)", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "f1", content: "core algorithm", tags: [], importance: 0.5 })
    ];
    const signals = new Map([
      ["f1", { recordId: "f1", recallCount: 10 }] // 10 ≥ default threshold (3)
    ]);

    const result = reconcileMemory(memories, { ...BASE_OPTS, signals });
    const rw = result.reweightingProposals.find((p) => p.recordId === "f1");
    expect(rw).toBeDefined();
    expect(rw!.reason).toBe("strengthen_frequent");
    expect(rw!.delta).toBeGreaterThan(0);
    expect(rw!.proposedImportance).toBeGreaterThan(0.5);
    expect(rw!.proposedImportance).toBeLessThanOrEqual(1.0);
    expect(rw!.applied).toBe(false);
    expect(rw!.reversible).toBe(true);
  });

  it("weakens a trivial low-importance memory (delta < 0, weaken_trivial)", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "t1", content: "minor detail", tags: [], importance: 0.1 })
      // no signal → recallCount defaults to 0
    ];

    const result = reconcileMemory(memories, { ...BASE_OPTS });
    const rw = result.reweightingProposals.find((p) => p.recordId === "t1");
    expect(rw).toBeDefined();
    expect(rw!.reason).toBe("weaken_trivial");
    expect(rw!.delta).toBeLessThan(0);
    expect(rw!.proposedImportance).toBeLessThan(0.1);
    expect(rw!.proposedImportance).toBeGreaterThanOrEqual(0);
  });

  it("weakens a stale memory (delta < 0, weaken_stale)", () => {
    const staleRecord = makeRecord({
      id: "s1",
      content: "old knowledge",
      tags: [],
      importance: 0.6,
      createdAt: OLD_DATE // >30 days before FIXED_NOW
    });

    const result = reconcileMemory([staleRecord], { ...BASE_OPTS });
    const rw = result.reweightingProposals.find((p) => p.recordId === "s1");
    expect(rw).toBeDefined();
    expect(rw!.reason).toBe("weaken_stale");
    expect(rw!.delta).toBeLessThan(0);
    expect(rw!.applied).toBe(false);
    expect(rw!.reversible).toBe(true);
  });

  it("proposed importance is clamped to [0, 1]", () => {
    // importance already at max → strengthen should still be bounded.
    const memories: MemoryRecord[] = [
      makeRecord({ id: "hi", content: "critical fact", tags: [], importance: 0.99 })
    ];
    const signals = new Map([["hi", { recordId: "hi", recallCount: 100 }]]);

    const result = reconcileMemory(memories, { ...BASE_OPTS, signals, maxImportanceDelta: 0.5 });
    const rw = result.reweightingProposals.find((p) => p.recordId === "hi");
    if (rw) {
      expect(rw.proposedImportance).toBeLessThanOrEqual(1.0);
      expect(rw.proposedImportance).toBeGreaterThanOrEqual(0);
    }
    // importance at 0.99 + any delta ≤ 0.5 would be 1.0 after clamping.
    // Verify the proposal is either absent (0.99 rounds to 1.0 before delta)
    // or clamped properly.
    if (rw) {
      expect(rw.proposedImportance).toBeLessThanOrEqual(1.0);
    }
  });
});

// ---------------------------------------------------------------------------
// D. Proposal invariants
// ---------------------------------------------------------------------------

describe("reconcileMemory — proposal invariants", () => {
  it("all proposals carry applied:false and reversible:true", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "i1", content: "alpha topic shared concept", tags: ["topic", "alpha"], importance: 0.1 }),
      makeRecord({ id: "i2", content: "alpha topic shared concept two", tags: ["topic", "alpha"], importance: 0.5 }),
      makeRecord({ id: "i3", content: "critical item", tags: [], importance: 0.8 })
    ];
    const signals = new Map([
      ["i1", { recordId: "i1", contradictsPeerId: "i2" }],
      ["i3", { recordId: "i3", recallCount: 5 }]
    ]);

    const result = reconcileMemory(memories, {
      ...BASE_OPTS,
      signals,
      tagSimilarityThreshold: 0.1
    });

    for (const p of result.allProposals) {
      expect(p.applied).toBe(false);
      expect(p.reversible).toBe(true);
    }
    expect(result.applied).toBe(false);
    expect(result.reversible).toBe(true);
  });

  it("never mutates the input array", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "m1", content: "stable content", tags: ["foo"], importance: 0.4 }),
      makeRecord({ id: "m2", content: "stable content", tags: ["foo"], importance: 0.4 })
    ];
    const originalLength = memories.length;
    const originalFirst = { ...memories[0]! };

    reconcileMemory(memories, { ...BASE_OPTS, tagSimilarityThreshold: 0.1 });

    // Array not extended.
    expect(memories).toHaveLength(originalLength);
    // First record not mutated.
    expect(memories[0]!.id).toBe(originalFirst.id);
    expect(memories[0]!.importance).toBe(originalFirst.importance);
    expect(memories[0]!.content).toBe(originalFirst.content);
  });

  it("identical inputs produce identical fingerprints (determinism)", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "d1", content: "concept A", tags: ["shared"] }),
      makeRecord({ id: "d2", content: "concept B", tags: ["shared"] })
    ];
    const opts: ReconcileMemoryOptions = { ...BASE_OPTS, tagSimilarityThreshold: 0.1 };

    const r1 = reconcileMemory(memories, opts);
    const r2 = reconcileMemory(memories, opts);

    expect(r1.fingerprint).toBe(r2.fingerprint);
    expect(r1.abstractionProposals.length).toBe(r2.abstractionProposals.length);
    if (r1.abstractionProposals[0] && r2.abstractionProposals[0]) {
      expect(r1.abstractionProposals[0].proposalId).toBe(r2.abstractionProposals[0].proposalId);
      expect(r1.abstractionProposals[0].semanticSummary.id).toBe(
        r2.abstractionProposals[0].semanticSummary.id
      );
    }
  });

  it("summary counts match the individual proposal arrays", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "s1", content: "python data science", tags: ["python"] }),
      makeRecord({ id: "s2", content: "python machine learning", tags: ["python"] }),
      makeRecord({ id: "s3", content: "stale thing", tags: [], importance: 0.05, createdAt: OLD_DATE })
    ];
    const result = reconcileMemory(memories, { ...BASE_OPTS, tagSimilarityThreshold: 0.1 });
    expect(result.summary.abstractionCount).toBe(result.abstractionProposals.length);
    expect(result.summary.contradictionCount).toBe(result.contradictionResolutionProposals.length);
    expect(result.summary.reweightingCount).toBe(result.reweightingProposals.length);
    expect(result.summary.totalProposals).toBe(result.allProposals.length);
  });
});

// ---------------------------------------------------------------------------
// E. Default-off / empty input
// ---------------------------------------------------------------------------

describe("reconcileMemory — default-off / empty", () => {
  it("returns zero proposals for an empty memory list", () => {
    const result = reconcileMemory([], BASE_OPTS);
    expect(result.inputRecordCount).toBe(0);
    expect(result.abstractionProposals).toHaveLength(0);
    expect(result.contradictionResolutionProposals).toHaveLength(0);
    expect(result.reweightingProposals).toHaveLength(0);
    expect(result.allProposals).toHaveLength(0);
    expect(result.applied).toBe(false);
    expect(result.reversible).toBe(true);
    expect(result.protocol).toBe(OMEGA_MEMORY_RECONCILIATION_PROTOCOL);
  });

  it("emits no false-positive contradiction proposals without signals", () => {
    const memories: MemoryRecord[] = [
      makeRecord({ id: "fp1", content: "cats are mammals", tags: [] }),
      makeRecord({ id: "fp2", content: "dogs are mammals", tags: [] }),
      makeRecord({ id: "fp3", content: "birds can fly", tags: [] })
    ];
    const result = reconcileMemory(memories, BASE_OPTS);
    expect(result.contradictionResolutionProposals).toHaveLength(0);
  });

  it("reconciledAt matches the injected now timestamp", () => {
    const result = reconcileMemory([], { ...BASE_OPTS, now: FIXED_NOW });
    expect(result.reconciledAt).toBe(FIXED_NOW);
  });
});
