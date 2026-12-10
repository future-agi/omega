/**
 * Semantic consolidation + bounded compaction (4D.1 / 4D.7).
 *
 *  - Two semantically-equal (paraphrased) memories merge into ONE candidate when an embedder is
 *    present, and do NOT merge under the byte-identical fallback (no embedder).
 *  - A compaction pass evicts a decayed + never-validated + unused memory, PRESERVES a validated
 *    (promoted) one, honors the per-run cap, and leaves a provenance tombstone for every eviction.
 */

import { describe, expect, it } from "vitest";

import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createMemoryScopeRef,
  createPromotionDecision,
  type OmegaMemoryScopeRef,
  type PromotionDecision
} from "../contracts.js";
import type { MemoryEmbedder } from "../embedding.js";
import { createMemoryEventLog, type MemoryEventLog } from "../event-log/index.js";
import {
  CONSOLIDATED_FROM_KEY,
  compactLowValueMemories,
  runConsolidationCycle,
  runSemanticConsolidationCycle
} from "./index.js";

// --- fixtures ----------------------------------------------------------------------------------

function agentScope(): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "scope-agent-a1", scope: "agent", orgId: "acme", agentId: "a1" });
}

function producer() {
  return { id: "worker-1", source: "learning" as const, agentId: "a1" };
}

function newLog(now?: () => string): MemoryEventLog {
  return createMemoryEventLog(now !== undefined ? { now } : {});
}

function observe(log: MemoryEventLog, scope: OmegaMemoryScopeRef, text: string, recordedAt?: string): string {
  return log.append({
    kind: "observe",
    scope,
    producer: producer(),
    ...(recordedAt !== undefined ? { recordedAt } : {}),
    content: { text }
  }).id;
}

/** A deterministic embedder: exact text -> fixed vector. Unknown text embeds to a neutral vector. */
function stubEmbedder(vectors: Readonly<Record<string, number[]>>): MemoryEmbedder {
  return { id: "stub-embedder", embed: (text: string) => vectors[text] ?? [0, 0, 1] };
}

function promotionDecision(subjectId: string): PromotionDecision {
  const contract = createGroundTruthContract({
    subjectKind: "memory",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"],
    requiredEvidenceRefs: ["exec-log"]
  });
  const receipt = createGroundTruthReceipt({
    subject: { kind: "memory", id: subjectId },
    contract,
    verifier: { id: "exec-verifier", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "exec-check", status: "passed", assertions: ["re-derived under execution"], evidenceRefs: ["exec-log"] }]
  });
  return createPromotionDecision({
    decision: "promote",
    subject: { kind: "memory", id: subjectId },
    reason: "execution oracle re-derived the claim",
    groundTruthReceipts: [receipt]
  });
}

function promote(log: MemoryEventLog, scope: OmegaMemoryScopeRef, targetId: string): void {
  log.append({ kind: "promote", scope, producer: producer(), targetEventId: targetId, promotionDecision: promotionDecision(targetId) });
}

const PARAPHRASE_A = "Deploy failed due to a network timeout";
const PARAPHRASE_B = "The deployment failed because of a network timeout";
const UNRELATED = "User prefers dark mode in the editor";

// --- semantic consolidation --------------------------------------------------------------------

describe("runSemanticConsolidationCycle", () => {
  it("merges two paraphrased memories into ONE candidate when an embedder is present", async () => {
    const scope = agentScope();
    const log = newLog(() => "2026-07-07T00:00:00.000Z");
    const aId = observe(log, scope, PARAPHRASE_A);
    const bId = observe(log, scope, PARAPHRASE_B);
    observe(log, scope, UNRELATED);

    const embedder = stubEmbedder({
      [PARAPHRASE_A]: [1, 0.98, 0.02],
      [PARAPHRASE_B]: [0.99, 1, 0.03],
      [UNRELATED]: [0.02, 0.05, 1]
    });

    const report = await runSemanticConsolidationCycle(log, { scope, embedder });

    expect(report.consolidatedCandidates).toHaveLength(1);
    const candidate = report.consolidatedCandidates[0];
    expect(candidate?.consolidatedFrom).toEqual([aId, bId]);

    // The appended summary is UNVERIFIED and cites both paraphrases (provenance, never a silent merge).
    const summary = log.getEvent(candidate?.eventId ?? "");
    expect(summary?.metadata?.[CONSOLIDATED_FROM_KEY]).toEqual([aId, bId]);
    expect(log.effectiveTier(candidate?.eventId ?? "")).toBe("unverified");
    expect(report.contradictionClusters).toHaveLength(0);
  });

  it("does NOT merge paraphrases under the byte-identical fallback (no embedder)", async () => {
    const scope = agentScope();
    const log = newLog(() => "2026-07-07T00:00:00.000Z");
    observe(log, scope, PARAPHRASE_A);
    observe(log, scope, PARAPHRASE_B);

    // Both the async passthrough and the sync core leave distinct-byte content ungrouped.
    const viaAsync = await runSemanticConsolidationCycle(log, { scope });
    const viaSync = runConsolidationCycle(log, { scope });
    expect(viaAsync.consolidatedCandidates).toHaveLength(0);
    expect(viaSync.consolidatedCandidates).toHaveLength(0);
  });

  it("still merges byte-identical repeats with an embedder present (superset, not a regression)", async () => {
    const scope = agentScope();
    const log = newLog(() => "2026-07-07T00:00:00.000Z");
    const first = observe(log, scope, PARAPHRASE_A);
    const second = observe(log, scope, PARAPHRASE_A);
    const embedder = stubEmbedder({ [PARAPHRASE_A]: [1, 0.98, 0.02] });

    const report = await runSemanticConsolidationCycle(log, { scope, embedder });
    expect(report.consolidatedCandidates).toHaveLength(1);
    expect(report.consolidatedCandidates[0]?.consolidatedFrom).toEqual([first, second]);
  });
});

// --- bounded compaction ------------------------------------------------------------------------

describe("compactLowValueMemories", () => {
  const NOW = "2026-07-07T00:00:00.000Z";
  const OLD = "2020-01-01T00:00:00.000Z";

  it("evicts a decayed + unused memory, preserves a validated one, and leaves a tombstone", () => {
    const scope = agentScope();
    const log = newLog(() => NOW);
    const decayedId = observe(log, scope, "stale unverified note", OLD);
    const freshId = observe(log, scope, "recent unverified note", NOW);
    const validatedId = observe(log, scope, "verified truth", OLD);
    promote(log, scope, validatedId);

    const report = compactLowValueMemories(log, { scope, decayAgeMs: 1000, maxEvictions: 10 }, { now: () => NOW });

    expect(report.evicted).toEqual([decayedId]);
    expect(report.protected).toEqual([validatedId]);
    expect(report.retained).toEqual([freshId]);

    // The tombstone is appended through the log's own delete verb: provenance preserved, never a silent drop.
    expect(report.tombstones).toHaveLength(1);
    expect(log.isDeleted(decayedId)).toBe(true);
    expect(log.isDeleted(validatedId)).toBe(false);
    expect(log.isDeleted(freshId)).toBe(false);
    const tombstone = log.listTombstones().find((t) => t.targetEventId === decayedId);
    expect(tombstone?.kind).toBe("delete");
    expect(tombstone?.reason).toContain("compaction");
  });

  it("is bounded: maxEvictions caps a run, oldest first", () => {
    const scope = agentScope();
    const log = newLog(() => NOW);
    const oldest = observe(log, scope, "oldest low-value", "2020-01-01T00:00:00.000Z");
    const olderStill = observe(log, scope, "newer low-value", "2021-01-01T00:00:00.000Z");

    const report = compactLowValueMemories(log, { scope, decayAgeMs: 1000, maxEvictions: 1 }, { now: () => NOW });

    expect(report.evicted).toEqual([oldest]);
    expect(report.retained).toEqual([olderStill]);
    expect(log.isDeleted(oldest)).toBe(true);
    expect(log.isDeleted(olderStill)).toBe(false);
  });

  it("dryRun reports the eviction without appending a tombstone", () => {
    const scope = agentScope();
    const log = newLog(() => NOW);
    const decayedId = observe(log, scope, "stale unverified note", OLD);

    const report = compactLowValueMemories(log, { scope, decayAgeMs: 1000, maxEvictions: 10 }, { now: () => NOW, dryRun: true });

    expect(report.dryRun).toBe(true);
    expect(report.evicted).toEqual([decayedId]);
    expect(report.tombstones).toHaveLength(0);
    expect(log.isDeleted(decayedId)).toBe(false);
  });

  it("protects an unverified memory that a live consolidation summary cites (used, not low-value)", () => {
    const scope = agentScope();
    const log = newLog(() => NOW);
    // Two byte-identical old repeats -> consolidation cites both -> they are USED.
    const r1 = observe(log, scope, "repeated observation", OLD);
    const r2 = observe(log, scope, "repeated observation", OLD);
    runConsolidationCycle(log, { scope, now: () => OLD });

    const report = compactLowValueMemories(log, { scope, decayAgeMs: 1000, maxEvictions: 10 }, { now: () => NOW });

    expect(report.evicted).not.toContain(r1);
    expect(report.evicted).not.toContain(r2);
    expect(log.isDeleted(r1)).toBe(false);
    expect(log.isDeleted(r2)).toBe(false);
  });
});
