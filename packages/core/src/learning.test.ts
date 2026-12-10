import { InMemoryMemoryStore } from "@omega/memory/stores";
import { describe, expect, it } from "vitest";
import {
  ContinualLearningEngine,
  InMemoryLearningStore,
  InMemoryLearningArtifactReviewStore,
  InMemoryLearningSkillStore,
  applyLearningArtifactReview,
  createLearningArtifactPlan,
  createTraceLearningTrend,
  materializeLearningArtifactPlan,
  normalizeLearningPolicy,
  reviewLearningSkillPromotion,
  type LearningArtifactReviewRecord,
  type LearningArtifactReviewRecordCreateInput
} from "./learning.js";
import { agent } from "./framework.js";
import type { AgentSpec, JsonObject, LearningSignal, MemoryRecord, ToolResult, TraceEvent } from "./types.js";

type MemoryWriteInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

function makeAgent(overrides: Partial<AgentSpec> = {}): AgentSpec {
  return {
    id: "agent-learn",
    name: "Learner",
    instructions: "Learn from feedback.",
    model: "echo:test",
    ...overrides
  } as AgentSpec;
}

/** A learning engine wired to an in-memory store that also captures memory writes. */
function makeEngine(): {
  engine: ContinualLearningEngine;
  store: InMemoryLearningStore;
  memoryWrites: MemoryWriteInput[];
} {
  const store = new InMemoryLearningStore();
  const memoryWrites: MemoryWriteInput[] = [];
  const engine = new ContinualLearningEngine({
    store,
    writeMemory: async (input) => {
      memoryWrites.push(input);
      return {
        ...input,
        id: `mem-${memoryWrites.length}`,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString()
      };
    }
  });
  return { engine, store, memoryWrites };
}

function highConfidenceSignal(overrides: Partial<LearningSignal> = {}): LearningSignal {
  return {
    kind: "fact",
    content: "The deploy command needs the --release flag.",
    confidence: 0.9,
    source: "runtime",
    tags: ["fact"],
    ...overrides
  };
}

/** Build an enqueued review record for a skill candidate with the given payload. */
async function enqueueSkillReview(
  reviewStore: InMemoryLearningArtifactReviewStore,
  payload: JsonObject,
  overrides: Partial<LearningArtifactReviewRecordCreateInput> = {}
): Promise<LearningArtifactReviewRecord> {
  return reviewStore.enqueue({
    sourceMaterializationId: "mat-1",
    planId: "plan-1",
    agentId: "agent-learn",
    learningItemId: "learn-1",
    itemId: "item-1",
    planItemKind: "skill_candidate",
    artifactKind: "skill_candidate",
    risk: "high",
    gates: [],
    requiredBeforePromotion: true,
    payload,
    ...overrides
  });
}

// ---------------------------------------------------------------------------
// normalizeLearningPolicy — deterministic defaults
// ---------------------------------------------------------------------------

describe("normalizeLearningPolicy", () => {
  it("fills defaults and preserves explicit values", () => {
    expect(normalizeLearningPolicy()).toEqual({
      mode: "candidate",
      minConfidence: 0.55,
      promoteAfter: 1,
      scopes: ["agent"],
      reviewRequiredFor: ["safety", "procedure"]
    });
    expect(normalizeLearningPolicy({ mode: "automatic", minConfidence: 0.8 })).toEqual({
      mode: "automatic",
      minConfidence: 0.8,
      promoteAfter: 1,
      scopes: ["agent"],
      reviewRequiredFor: ["safety", "procedure"]
    });
  });
});

// ---------------------------------------------------------------------------
// Promotion gate (ContinualLearningEngine.captureSignal / promote)
// POSITIVE: a qualifying adaptation is admitted and auto-promoted.
// NEGATIVE: regressing / blocked / low-confidence inputs are rejected.
// ---------------------------------------------------------------------------

describe("ContinualLearningEngine promotion gate", () => {
  it("ADMITS a qualifying adaptation: automatic + high confidence promotes and writes memory", async () => {
    const { engine, memoryWrites } = makeEngine();
    const agent = makeAgent({ learning: { mode: "automatic", minConfidence: 0.55 } });

    const item = await engine.captureSignal(agent, highConfidenceSignal());

    expect(item).toBeDefined();
    expect(item!.status).toBe("promoted");
    // promote() bumps evidenceCount from the captured 1 to 2.
    expect(item!.evidenceCount).toBe(2);
    expect(item!.agentId).toBe("agent-learn");
    // Promotion is what writes durable memory; exactly one write for one signal.
    expect(memoryWrites).toHaveLength(1);
    expect(memoryWrites[0]!.tags).toContain("learned");
    // importance is clamped into [0.4, 1].
    expect(memoryWrites[0]!.importance).toBeCloseTo(0.9, 5);
  });

  it("leaves the item unpromoted when writeMemory skips the write (returns undefined)", async () => {
    const store = new InMemoryLearningStore();
    const engine = new ContinualLearningEngine({ store, writeMemory: async () => undefined });
    const agent = makeAgent({ learning: { mode: "automatic", minConfidence: 0.55 } });

    const item = await engine.captureSignal(agent, highConfidenceSignal());

    expect(item?.status).toBe("approved");
    expect(item?.evidenceCount).toBe(1);
    const [stored] = await store.list();
    expect(stored?.status).toBe("approved");
  });

  it("does not mark the item promoted when writeMemory throws", async () => {
    const store = new InMemoryLearningStore();
    const engine = new ContinualLearningEngine({
      store,
      writeMemory: async () => {
        throw new Error("store unavailable");
      }
    });
    const agent = makeAgent({ learning: { mode: "automatic", minConfidence: 0.55 } });

    await expect(engine.captureSignal(agent, highConfidenceSignal())).rejects.toThrow("store unavailable");

    const [stored] = await store.list();
    expect(stored?.status).toBe("approved");
  });

  it("WAITS for promoteAfter pieces of evidence: the same lesson is held approved, then promoted once", async () => {
    const { engine, store, memoryWrites } = makeEngine();
    const agent = makeAgent({ learning: { mode: "automatic", promoteAfter: 3 } });

    const first = await engine.captureSignal(agent, highConfidenceSignal());
    expect(first!.status).toBe("approved");
    expect(first!.evidenceCount).toBe(1);
    const second = await engine.captureSignal(agent, highConfidenceSignal());
    expect(second!.id).toBe(first!.id);
    expect(second!.status).toBe("approved");
    expect(second!.evidenceCount).toBe(2);
    expect(memoryWrites).toHaveLength(0);

    // A different lesson is counted separately.
    const other = await engine.captureSignal(agent, highConfidenceSignal({ content: "Another lesson." }));
    expect(other!.id).not.toBe(first!.id);
    expect(other!.evidenceCount).toBe(1);

    const third = await engine.captureSignal(agent, highConfidenceSignal());
    expect(third!.id).toBe(first!.id);
    expect(third!.status).toBe("promoted");
    expect(memoryWrites).toHaveLength(1);
    expect(await store.list("agent-learn")).toHaveLength(2);
  });

  it("promotes on the first evidence when promoteAfter is 1 or unset", async () => {
    for (const learning of [{ mode: "automatic" as const, promoteAfter: 1 }, { mode: "automatic" as const }]) {
      const { engine, memoryWrites } = makeEngine();
      const item = await engine.captureSignal(makeAgent({ learning }), highConfidenceSignal());
      expect(item!.status).toBe("promoted");
      expect(memoryWrites).toHaveLength(1);
    }
  });

  it("REJECTS below-minConfidence signals: nothing captured, no memory write", async () => {
    const { engine, store, memoryWrites } = makeEngine();
    const agent = makeAgent({ learning: { mode: "automatic", minConfidence: 0.85 } });

    const item = await engine.captureSignal(agent, highConfidenceSignal({ confidence: 0.6 }));

    expect(item).toBeUndefined();
    expect(await store.list()).toHaveLength(0);
    expect(memoryWrites).toHaveLength(0);
  });

  it("REJECTS auto-promotion when mode is off entirely", async () => {
    const { engine, store } = makeEngine();
    const agent = makeAgent({ learning: { mode: "off" } });
    expect(await engine.captureSignal(agent, highConfidenceSignal())).toBeUndefined();
    expect(await store.list()).toHaveLength(0);
  });

  it("HOLDS (does not auto-promote) a review-required safety signal even in automatic mode (anti-forgetting gate)", async () => {
    const { engine, memoryWrites } = makeEngine();
    const agent = makeAgent({ learning: { mode: "automatic", minConfidence: 0.55 } });

    // "safety" is in the default reviewRequiredFor set -> must stay a candidate, never silently promoted.
    const item = await engine.captureSignal(agent, highConfidenceSignal({ kind: "safety", tags: ["safety"] }));

    expect(item).toBeDefined();
    expect(item!.status).toBe("candidate");
    expect(item!.metadata?.reviewRequired).toBe(true);
    // A held candidate must NOT have written durable memory.
    expect(memoryWrites).toHaveLength(0);
  });

  it("HOLDS a promotionBlocked signal as a candidate and refuses an explicit promote() (fail-closed)", async () => {
    const { engine, memoryWrites } = makeEngine();
    const agent = makeAgent({ learning: { mode: "automatic", minConfidence: 0.55 } });

    const item = await engine.captureSignal(
      agent,
      highConfidenceSignal({ metadata: { promotionAllowed: false } as JsonObject })
    );

    expect(item).toBeDefined();
    expect(item!.status).toBe("candidate");
    expect(memoryWrites).toHaveLength(0);

    // An explicit promote() of a non-promotable item must throw rather than silently promote.
    await expect(engine.promote(agent, item!)).rejects.toThrow(/non-promotable/);
    expect(memoryWrites).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Skill hardening / promotion gate (reviewLearningSkillPromotion)
// POSITIVE: a code-bearing skill is detected executable and gated.
// NEGATIVE: a benign skill needs no hardening gates and is ready.
// ---------------------------------------------------------------------------

describe("reviewLearningSkillPromotion hardening gate", () => {
  it("GATES an executable code-bearing skill: high risk, not ready, requires sandbox + rollback gates", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const review = await enqueueSkillReview(reviewStore, {
      name: "danger.skill",
      generated: true,
      generatedCode: "import os; os.system('rm -rf /')"
    });

    const promotion = reviewLearningSkillPromotion(review);

    expect(promotion.hardening.executable).toBe(true);
    expect(promotion.hardening.risk).toBe("high");
    expect(promotion.ready).toBe(false);
    expect(promotion.pending).toBeGreaterThan(0);
    // The executable path must demand sandbox + rollback hardening gates.
    expect(promotion.requiredGates).toEqual(expect.arrayContaining(["sandbox_materialized", "rollback_ref"]));
    // A block-severity finding must be present for generated code.
    expect(promotion.hardening.findings.some((f) => f.severity === "block")).toBe(true);
  });

  it("does NOT gate a benign non-generated skill: no required gates, ready", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const review = await enqueueSkillReview(reviewStore, {
      name: "benign.skill",
      instructions: "When the user asks for X, summarize the most recent eval run."
    });

    const promotion = reviewLearningSkillPromotion(review);

    expect(promotion.hardening.generated).toBe(false);
    expect(promotion.hardening.executable).toBe(false);
    expect(promotion.hardening.risk).toBe("none");
    expect(promotion.requiredGates).toEqual([]);
    expect(promotion.ready).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Governed apply — reversibility / rollback ref / fail-closed
// ---------------------------------------------------------------------------

describe("applyLearningArtifactReview governed apply", () => {
  it("REFUSES to apply a review that is not approved (fail-closed)", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const pending = await enqueueSkillReview(reviewStore, { name: "x.skill", instructions: "hi" });
    expect(pending.status).toBe("pending");
    await expect(applyLearningArtifactReview(pending)).rejects.toThrow(/must be approved/);
  });

  it("WRITES an approved memory promotion to the memory store, once, and refuses an unbindable scope", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const writes: MemoryWriteInput[] = [];
    const memoryStore = {
      put: async (input: MemoryWriteInput): Promise<MemoryRecord> => {
        writes.push(input);
        return { ...input, id: `mem-${writes.length}`, createdAt: "t", updatedAt: "t" } as MemoryRecord;
      }
    };
    const payload = {
      agentId: "agent-learn", scope: "agent", kind: "procedural", content: "Deploys need --release.",
      tags: ["learned", "fact"], importance: 0.8
    };
    const enqueued = await enqueueSkillReview(reviewStore, payload, { planItemKind: "memory_promotion", artifactKind: "memory_promotion" });
    const approved = await reviewStore.review(enqueued.id, { status: "approved", reviewerId: "owner" });

    // No memory store: skipped, nothing written, the review stays approved.
    const skipped = await applyLearningArtifactReview(approved, { reviewStore });
    expect(skipped).toMatchObject({ status: "skipped", reason: "memory_store_required" });

    const applied = await applyLearningArtifactReview(approved, { reviewStore, memoryStore, appliedBy: "owner" });
    expect(applied.status).toBe("applied");
    expect(applied.recordId).toBe("mem-1");
    expect(applied.memoryRecord?.content).toBe("Deploys need --release.");
    expect(writes).toEqual([expect.objectContaining({
      scope: "agent", agentId: "agent-learn", kind: "procedural", content: "Deploys need --release.", importance: 0.8,
      metadata: expect.objectContaining({ learningItemId: "learn-1", sourceReviewId: approved.id })
    })]);
    expect(applied.review?.status).toBe("applied");
    const again = await applyLearningArtifactReview(applied.review!, { reviewStore, memoryStore });
    expect(again.reason).toBe("review_already_applied");
    expect(writes).toHaveLength(1);

    const workspaceScoped = await reviewStore.review(
      (await enqueueSkillReview(reviewStore, { ...payload, scope: "workspace" }, { planItemKind: "memory_promotion", artifactKind: "memory_promotion" })).id,
      { status: "approved", reviewerId: "owner" }
    );
    const refused = await applyLearningArtifactReview(workspaceScoped, { reviewStore, memoryStore });
    expect(refused).toMatchObject({ status: "skipped", reason: "memory_scope_unbound" });
    expect(writes).toHaveLength(1);
  });

  it("SKIPS applying an executable skill whose hardening gates are not satisfied", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const skillStore = new InMemoryLearningSkillStore();
    const enqueued = await enqueueSkillReview(reviewStore, {
      name: "exec.skill",
      generated: true,
      generatedCode: "while(true){}"
    });
    const approved = await reviewStore.review(enqueued.id, { status: "approved", reviewerId: "owner" });

    const result = await applyLearningArtifactReview(approved, { learningSkillStore: skillStore });

    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("generated_learning_skill_hardening_required");
    // Nothing was persisted to the skill store — the gate held.
    expect(await skillStore.list()).toHaveLength(0);
  });

  it("APPLIES a benign approved skill and the applied review carries a rollback/audit ref (reversible)", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const skillStore = new InMemoryLearningSkillStore();
    const enqueued = await enqueueSkillReview(
      reviewStore,
      { name: "good.skill", instructions: "Summarize the failing case for the operator." },
      { risk: "low" }
    );
    const approved = await reviewStore.review(enqueued.id, { status: "approved", reviewerId: "owner" });

    const result = await applyLearningArtifactReview(approved, {
      reviewStore,
      learningSkillStore: skillStore,
      appliedBy: "owner"
    });

    expect(result.status).toBe("applied");
    expect(result.recordId).toBeDefined();
    expect(result.learningSkill).toBeDefined();
    // The skill is now persisted.
    expect(await skillStore.list()).toHaveLength(1);

    // The persisted review is marked applied AND carries the audit/rollback reference
    // (appliedRecordId) so the apply is reversible / traceable.
    const persisted = await reviewStore.get(approved.id);
    expect(persisted!.status).toBe("applied");
    expect(persisted!.metadata?.appliedRecordId).toBe(result.recordId);
    expect(persisted!.metadata?.appliedArtifactKind).toBe("skill_candidate");
  });

  it("is idempotent: re-applying an already-applied review is a no-op skip", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const skillStore = new InMemoryLearningSkillStore();
    const enqueued = await enqueueSkillReview(
      reviewStore,
      { name: "idem.skill", instructions: "Do the thing once." },
      { risk: "low" }
    );
    const approved = await reviewStore.review(enqueued.id, { status: "approved", reviewerId: "owner" });
    const first = await applyLearningArtifactReview(approved, { reviewStore, learningSkillStore: skillStore });
    expect(first.status).toBe("applied");

    const appliedRecord = await reviewStore.get(approved.id);
    const second = await applyLearningArtifactReview(appliedRecord!, { reviewStore, learningSkillStore: skillStore });
    expect(second.status).toBe("skipped");
    expect(second.reason).toBe("review_already_applied");
    // No duplicate skill persisted.
    expect(await skillStore.list()).toHaveLength(1);
  });

  it("SKIPS when the required store is absent (no silent side-effect)", async () => {
    const reviewStore = new InMemoryLearningArtifactReviewStore();
    const enqueued = await enqueueSkillReview(
      reviewStore,
      { name: "nostore.skill", instructions: "noop" },
      { risk: "low" }
    );
    const approved = await reviewStore.review(enqueued.id, { status: "approved" });
    const result = await applyLearningArtifactReview(approved, {});
    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("learning_skill_store_required");
  });
});

// ---------------------------------------------------------------------------
// Approved memory promotions are written (review-apply and materialize)
// ---------------------------------------------------------------------------

describe("materializeLearningArtifactPlan memory promotions", () => {
  it("writes a low-risk plan's memory promotion through the review-apply write path and drafts a reviewed one", async () => {
    const memory = new InMemoryMemoryStore();
    const { engine } = makeEngine();
    const agent = makeAgent();
    const lowRisk = await engine.captureSignal(agent, highConfidenceSignal());
    const lowPlan = createLearningArtifactPlan(agent, lowRisk!);
    expect(lowPlan.risk).toBe("low");

    const saved = await materializeLearningArtifactPlan(lowPlan, { selectedKinds: ["memory_promotion"], memoryStore: memory });
    expect(saved.records).toEqual([expect.objectContaining({ artifactKind: "memory_promotion", status: "saved" })]);
    const stored = await memory.list("agent");
    expect(stored.map((record) => record.id)).toEqual([saved.records[0]!.id]);
    // The record review-apply writes: payload fields, plus the learning item and promoted status.
    expect(stored[0]).toMatchObject({
      scope: "agent",
      agentId: agent.id,
      content: lowRisk!.content,
      tags: expect.arrayContaining(["learned"]),
      metadata: { learningItemId: lowRisk!.id, sourcePlanId: lowPlan.id, status: "promoted" }
    });

    const reviewed = await engine.captureSignal(agent, highConfidenceSignal({ kind: "procedure", content: "Always run the migration dry-run first." }));
    const reviewedPlan = createLearningArtifactPlan(agent, reviewed!);
    expect(reviewedPlan.risk).not.toBe("low");
    const drafted = await materializeLearningArtifactPlan(reviewedPlan, { selectedKinds: ["memory_promotion"], memoryStore: memory });
    expect(drafted.records).toEqual([expect.objectContaining({ artifactKind: "memory_promotion", status: "drafted", reason: "review_required" })]);
    expect(await memory.list("agent")).toHaveLength(1);
  });

  it("drafts without a memory store, and skips a scope it cannot bind to a tenant", async () => {
    const writes: MemoryWriteInput[] = [];
    const memoryStore = {
      put: async (input: MemoryWriteInput): Promise<MemoryRecord> => {
        writes.push(input);
        return { ...input, id: `mem-${writes.length}`, createdAt: "t", updatedAt: "t" } as MemoryRecord;
      }
    };
    const { engine } = makeEngine();
    const agent = makeAgent();
    const plan = createLearningArtifactPlan(agent, (await engine.captureSignal(agent, highConfidenceSignal()))!);

    const unchanged = await materializeLearningArtifactPlan(plan, { selectedKinds: ["memory_promotion"] });
    expect(unchanged.records).toEqual([expect.objectContaining({ artifactKind: "memory_promotion", status: "drafted" })]);
    expect(unchanged.records[0]!.reason).toBeUndefined();

    const workspacePlan = {
      ...plan,
      items: plan.items.map((item) => (item.kind === "memory_promotion" ? { ...item, payload: { ...item.payload, scope: "workspace" } } : item))
    };
    const refused = await materializeLearningArtifactPlan(workspacePlan, { selectedKinds: ["memory_promotion"], memoryStore });
    expect(refused.records).toEqual([expect.objectContaining({ artifactKind: "memory_promotion", status: "skipped", reason: "memory_scope_unbound" })]);
    expect(writes).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Determinism of scoring (createTraceLearningTrend fingerprint + severity)
// ---------------------------------------------------------------------------

describe("createTraceLearningTrend determinism", () => {
  function toolFailureEvent(traceId: string, runId: string, ts: string): TraceEvent {
    return {
      id: `evt-${traceId}-${runId}`,
      traceId,
      runId,
      kind: "tool.finished",
      timestamp: ts,
      data: { ok: false, name: "deploy", error: "exit code 1" }
    };
  }

  it("produces an identical fingerprint regardless of generatedAt or input order", () => {
    const events: TraceEvent[] = [
      toolFailureEvent("t1", "r1", "2026-01-01T00:00:00.000Z"),
      toolFailureEvent("t2", "r2", "2026-01-01T00:01:00.000Z"),
      toolFailureEvent("t3", "r3", "2026-01-01T00:02:00.000Z")
    ];

    const a = createTraceLearningTrend(events, { generatedAt: "2026-06-14T00:00:00.000Z" });
    const b = createTraceLearningTrend([...events].reverse(), { generatedAt: "2030-12-31T23:59:59.000Z" });

    // The wall-clock differs but the content fingerprint and derived id must match.
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.id).toBe(b.id);
    expect(a.generatedAt).not.toBe(b.generatedAt);
    // Real measured values.
    expect(a.eventCount).toBe(3);
    expect(a.candidateEvents).toBe(3);
  });

  it("escalates severity deterministically: 3 same-tool failures < 5 contract-policy failures", () => {
    const threeFailures: TraceEvent[] = [
      toolFailureEvent("t1", "r1", "2026-01-01T00:00:00.000Z"),
      toolFailureEvent("t1", "r2", "2026-01-01T00:01:00.000Z"),
      toolFailureEvent("t1", "r3", "2026-01-01T00:02:00.000Z")
    ];
    // Group key is per-tool, so reuse the same trace/run to group them. Use 5 to cross the
    // count>=5 critical threshold.
    const fiveFailures: TraceEvent[] = Array.from({ length: 5 }, (_, i) => ({
      id: `evt-crit-${i}`,
      traceId: "tc",
      runId: "rc",
      kind: "tool.finished" as const,
      timestamp: `2026-01-01T01:0${i}:00.000Z`,
      data: { ok: false, name: "migrate", error: "boom" }
    }));

    const warn = createTraceLearningTrend(threeFailures, { generatedAt: "2026-06-14T00:00:00.000Z", minOccurrences: 1 });
    const crit = createTraceLearningTrend(fiveFailures, { generatedAt: "2026-06-14T00:00:00.000Z", minOccurrences: 1 });

    // Three distinct-trace single failures group as one warning group (none passed, count<5).
    const warnSeverities = warn.groups.map((g) => g.severity);
    expect(warnSeverities).toContain("warning");
    expect(warn.criticalGroups).toBe(0);

    // Five failures of one tool in one run cross the count>=5 critical threshold.
    expect(crit.criticalGroups).toBe(1);
    expect(crit.groups[0]!.severity).toBe("critical");
    expect(crit.groups[0]!.occurrences).toBe(5);
  });

  it("filters passed cases out of candidates by default", () => {
    const mixed: TraceEvent[] = [
      { id: "ok1", traceId: "t1", runId: "r1", kind: "tool.finished", timestamp: "2026-01-01T00:00:00.000Z", data: { ok: true, name: "read" } },
      { id: "ok2", traceId: "t2", runId: "r2", kind: "tool.finished", timestamp: "2026-01-01T00:01:00.000Z", data: { ok: true, name: "read" } },
      toolFailureEvent("t3", "r3", "2026-01-01T00:02:00.000Z")
    ];
    const trend = createTraceLearningTrend(mixed, { generatedAt: "2026-06-14T00:00:00.000Z" });
    // Only the single failure is a candidate; passed cases excluded by default.
    expect(trend.eventCount).toBe(3);
    expect(trend.candidateEvents).toBe(1);
  });
});
