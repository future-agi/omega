import { describe, expect, it } from "vitest";
import type { RunOutput, TraceEvent } from "./types.js";
import {
  OMEGA_CAUSAL_ATTRIBUTION_PROTOCOL,
  OMEGA_ROLLBACK_PROPOSAL_PROTOCOL,
  attributeRun,
  extractMemoryReadsFromTrace,
  extractRouteDecisionsFromTrace,
  extractSkillAdapterUsesFromTrace,
  isCausalAttribution,
  isRollbackProposal,
  proposeRollback,
  type AttributeRunInput,
  type OmegaCausalAttribution,
  type TraceMemoryRead,
  type TraceRouteDecision,
  type TraceSkillAdapterUse
} from "./causal-attribution.js";
import { EchoModelProvider, InMemoryMemoryStore, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, parseAgentSpec } from "./index.js";

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

function makeOutput(overrides: Partial<RunOutput> = {}): RunOutput {
  return {
    id: "run-001",
    agentId: "agent-001",
    sessionId: "sess-001",
    content: "This is the output",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace-001",
    ...overrides
  };
}

function makeMemoryRead(overrides: Partial<TraceMemoryRead> = {}): TraceMemoryRead {
  return {
    eventId: "evt-mem-001",
    memoryBlockId: "mem-block-abc",
    scope: "agent",
    retrievalScore: 0.8,
    ...overrides
  };
}

function makeSkillAdapterUse(overrides: Partial<TraceSkillAdapterUse> = {}): TraceSkillAdapterUse {
  return {
    eventId: "evt-tool-001",
    name: "web-search-adapter",
    ...overrides
  };
}

function makeRouteDecision(overrides: Partial<TraceRouteDecision> = {}): TraceRouteDecision {
  return {
    eventId: "evt-route-001",
    routeId: "route-policy-001",
    selectedModel: "gpt-4o-mini",
    priorModelRef: "gpt-4o",
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

describe("protocol constants", () => {
  it("exports OMEGA_CAUSAL_ATTRIBUTION_PROTOCOL = 'omega-causal-attribution/v0'", () => {
    expect(OMEGA_CAUSAL_ATTRIBUTION_PROTOCOL).toBe("omega-causal-attribution/v0");
  });

  it("exports OMEGA_ROLLBACK_PROPOSAL_PROTOCOL = 'omega-rollback-proposal/v0'", () => {
    expect(OMEGA_ROLLBACK_PROPOSAL_PROTOCOL).toBe("omega-rollback-proposal/v0");
  });
});

// ---------------------------------------------------------------------------
// Memory block attribution
// ---------------------------------------------------------------------------

describe("attributeRun — memory block cause", () => {
  it("ranks a recalled memory block as the top candidate when retrieval score is high", () => {
    const output = makeOutput({
      memoriesRecalled: [
        {
          id: "mem-block-abc",
          scope: "agent",
          content: "some bad memory content",
          tags: [],
          importance: 0.9,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z"
        }
      ]
    });

    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      memoryReads: [makeMemoryRead({ memoryBlockId: "mem-block-abc", retrievalScore: 0.8 })],
      skillAdapterUses: [makeSkillAdapterUse({ errorResult: false })]
    });

    expect(attr.protocol).toBe(OMEGA_CAUSAL_ATTRIBUTION_PROTOCOL);
    expect(attr.candidates.length).toBeGreaterThan(0);

    const top = attr.candidates[0]!;
    expect(top.kind).toBe("memory_block");
    expect(top.artifactId).toBe("mem-block-abc");
    expect(top.rollbackRef.opKind).toBe("restore_memory");
    expect(top.rollbackRef.targetId).toBe("mem-block-abc");
    // Recalled memory boost pushes score above 0.8
    expect(top.score).toBeGreaterThan(0.8);
  });

  it("memory block rollback ref contains the block id and scope", () => {
    const output = makeOutput();
    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      memoryReads: [makeMemoryRead({ memoryBlockId: "mem-xyz", scope: "session", retrievalScore: 0.7 })]
    });

    const memCandidate = attr.candidates.find((c) => c.kind === "memory_block");
    expect(memCandidate).toBeDefined();
    expect(memCandidate!.rollbackRef.opKind).toBe("restore_memory");
    expect(memCandidate!.rollbackRef.targetId).toBe("mem-xyz");
    expect(memCandidate!.rollbackRef.secondaryRef).toBe("session");
  });

  it("a memory block that was explicitly in memoriesRecalled scores higher than one that was not", () => {
    const output = makeOutput({
      memoriesRecalled: [
        {
          id: "mem-recalled",
          scope: "agent",
          content: "recalled content",
          tags: [],
          importance: 0.5,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z"
        }
      ]
    });

    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      memoryReads: [
        makeMemoryRead({ eventId: "e1", memoryBlockId: "mem-recalled", retrievalScore: 0.5 }),
        makeMemoryRead({ eventId: "e2", memoryBlockId: "mem-not-recalled", retrievalScore: 0.5 })
      ]
    });

    const recalled = attr.candidates.find((c) => c.artifactId === "mem-recalled");
    const notRecalled = attr.candidates.find((c) => c.artifactId === "mem-not-recalled");
    expect(recalled).toBeDefined();
    expect(notRecalled).toBeDefined();
    expect(recalled!.score).toBeGreaterThan(notRecalled!.score);
  });
});

// ---------------------------------------------------------------------------
// Skill/adapter attribution
// ---------------------------------------------------------------------------

describe("attributeRun — skill/adapter cause", () => {
  it("ranks an error-result adapter as a high-score candidate with retire ref", () => {
    const output = makeOutput();
    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      skillAdapterUses: [makeSkillAdapterUse({ name: "pdf-parser", errorResult: true })]
    });

    expect(attr.candidates.length).toBe(1);
    const top = attr.candidates[0]!;
    expect(top.kind).toBe("skill_adapter");
    expect(top.artifactId).toBe("pdf-parser");
    expect(top.score).toBe(0.85);
    expect(top.rollbackRef.opKind).toBe("retire_adapter");
    expect(top.rollbackRef.targetId).toBe("pdf-parser");
  });

  it("non-error adapter gets lower base score than error adapter", () => {
    const output = makeOutput();
    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      skillAdapterUses: [
        makeSkillAdapterUse({ eventId: "e1", name: "adapter-error", errorResult: true }),
        makeSkillAdapterUse({ eventId: "e2", name: "adapter-ok", errorResult: false })
      ]
    });

    const errCandidate = attr.candidates.find((c) => c.artifactId === "adapter-error");
    const okCandidate = attr.candidates.find((c) => c.artifactId === "adapter-ok");
    expect(errCandidate!.score).toBeGreaterThan(okCandidate!.score);
  });

  it("adapter candidate includes version in secondaryRef when provided", () => {
    const output = makeOutput();
    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      skillAdapterUses: [makeSkillAdapterUse({ name: "ocr-adapter", version: "2.1.0", errorResult: true })]
    });

    const c = attr.candidates.find((c) => c.artifactId === "ocr-adapter");
    expect(c).toBeDefined();
    expect(c!.rollbackRef.secondaryRef).toBe("2.1.0");
  });

  it("adapter candidate has correct retire rollback ref even without error result", () => {
    const output = makeOutput();
    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      skillAdapterUses: [makeSkillAdapterUse({ name: "summarizer", errorResult: false })]
    });

    const c = attr.candidates[0]!;
    expect(c.rollbackRef.opKind).toBe("retire_adapter");
    expect(c.rollbackRef.targetId).toBe("summarizer");
  });
});

// ---------------------------------------------------------------------------
// Route decision attribution
// ---------------------------------------------------------------------------

describe("attributeRun — routing/model decision cause", () => {
  it("ranks a non-default routing decision as a high-score candidate with revert-route ref", () => {
    const output = makeOutput();
    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      routeDecisions: [makeRouteDecision({ routeId: "experimental-route", nonDefault: true })]
    });

    expect(attr.candidates.length).toBe(1);
    const top = attr.candidates[0]!;
    expect(top.kind).toBe("route_decision");
    expect(top.artifactId).toBe("experimental-route");
    expect(top.score).toBe(0.75);
    expect(top.rollbackRef.opKind).toBe("revert_route");
    expect(top.rollbackRef.targetId).toBe("experimental-route");
  });

  it("default routing decision scores lower than non-default", () => {
    const output = makeOutput();
    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      routeDecisions: [
        makeRouteDecision({ eventId: "e1", routeId: "non-default-route", nonDefault: true }),
        makeRouteDecision({ eventId: "e2", routeId: "default-route", nonDefault: false })
      ]
    });

    const nonDefault = attr.candidates.find((c) => c.artifactId === "non-default-route");
    const defaultRoute = attr.candidates.find((c) => c.artifactId === "default-route");
    expect(nonDefault!.score).toBeGreaterThan(defaultRoute!.score);
  });

  it("route rollback ref carries the priorModelRef as secondaryRef", () => {
    const output = makeOutput();
    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      routeDecisions: [
        makeRouteDecision({
          routeId: "route-007",
          priorModelRef: "claude-3-opus",
          nonDefault: true
        })
      ]
    });

    const c = attr.candidates.find((c) => c.artifactId === "route-007");
    expect(c!.rollbackRef.secondaryRef).toBe("claude-3-opus");
  });
});

// ---------------------------------------------------------------------------
// Ranking across all cause kinds
// ---------------------------------------------------------------------------

describe("attributeRun — cross-kind ranking", () => {
  it("ranks error-adapter over non-default route over baseline memory when scores differ", () => {
    const output = makeOutput();
    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      memoryReads: [makeMemoryRead({ retrievalScore: 0.3 })],             // ~0.3
      skillAdapterUses: [makeSkillAdapterUse({ errorResult: true })],      // 0.85
      routeDecisions: [makeRouteDecision({ nonDefault: true })]            // 0.75
    });

    expect(attr.candidates[0]!.kind).toBe("skill_adapter");
    expect(attr.candidates[1]!.kind).toBe("route_decision");
    expect(attr.candidates[2]!.kind).toBe("memory_block");
  });

  it("is deterministic — same inputs produce the same fingerprint", () => {
    const input: AttributeRunInput = {
      output: makeOutput(),
      attributedAt: "2026-06-01T00:00:00.000Z",
      memoryReads: [makeMemoryRead()],
      skillAdapterUses: [makeSkillAdapterUse({ errorResult: false })],
      routeDecisions: [makeRouteDecision({ nonDefault: false })]
    };

    const a1 = attributeRun(input);
    const a2 = attributeRun(input);
    expect(a1.fingerprint).toBe(a2.fingerprint);
    expect(a1.candidates.map((c) => c.id)).toEqual(a2.candidates.map((c) => c.id));
  });

  it("returns no candidates (with informative summary) when trace has no signals", () => {
    const attr = attributeRun({ output: makeOutput(), attributedAt: "2026-06-01T00:00:00.000Z" });
    expect(attr.candidates).toHaveLength(0);
    expect(attr.summary).toContain("no candidates");
  });

  it("summary names the top cause kind and artifact id", () => {
    const output = makeOutput();
    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      skillAdapterUses: [makeSkillAdapterUse({ name: "my-adapter", errorResult: true })]
    });

    expect(attr.summary).toContain("skill_adapter");
    expect(attr.summary).toContain("my-adapter");
  });
});

// ---------------------------------------------------------------------------
// proposeRollback
// ---------------------------------------------------------------------------

describe("proposeRollback — one-op rollback proposal", () => {
  function buildAttr(kind: "memory_block" | "skill_adapter" | "route_decision"): OmegaCausalAttribution {
    const output = makeOutput();
    if (kind === "memory_block") {
      return attributeRun({
        output,
        attributedAt: "2026-06-01T00:00:00.000Z",
        memoryReads: [makeMemoryRead({ memoryBlockId: "block-999" })]
      });
    }
    if (kind === "skill_adapter") {
      return attributeRun({
        output,
        attributedAt: "2026-06-01T00:00:00.000Z",
        skillAdapterUses: [makeSkillAdapterUse({ name: "bad-adapter", version: "1.0.0", errorResult: true })]
      });
    }
    return attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:00.000Z",
      routeDecisions: [makeRouteDecision({ routeId: "route-exp", nonDefault: true, priorModelRef: "gpt-4o" })]
    });
  }

  it("yields applied:false and irreversible:false (non-destructive advisory proposal)", () => {
    // The proposal is NON-DESTRUCTIVE: calling proposeRollback must NOT mutate any store,
    // change any external state, or enact the op. It only produces a typed proposal artifact.
    // We verify this by checking that the original attribution is unchanged after proposal
    // and that applied:false / irreversible:false are set (advisory, never auto-enacted).
    const attr = buildAttr("memory_block");
    const fingerprintBefore = attr.fingerprint;
    const candidateCountBefore = attr.candidates.length;

    const proposal = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });

    // The proposal is advisory only — applied:false always.
    expect(proposal.applied).toBe(false);
    // The op carries a rollback mechanism enabling a caller-driven undo after enactment.
    expect(proposal.irreversible).toBe(false);

    // Non-destructive invariant: the original attribution is UNMODIFIED after proposing.
    // (proposeRollback must not mutate the attribution or any shared state.)
    expect(attr.fingerprint).toBe(fingerprintBefore);
    expect(attr.candidates.length).toBe(candidateCountBefore);

    // The proposal is a new object (not a mutation of the attribution).
    expect(proposal).not.toBe(attr);

    // A second call with the same inputs produces an identical proposal (idempotent, pure).
    const proposal2 = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });
    expect(proposal2.fingerprint).toBe(proposal.fingerprint);
    expect(proposal2.applied).toBe(false);
  });

  it("proposal protocol is omega-rollback-proposal/v0", () => {
    const attr = buildAttr("skill_adapter");
    const proposal = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });
    expect(proposal.protocol).toBe(OMEGA_ROLLBACK_PROPOSAL_PROTOCOL);
  });

  it("proposal for a memory-block cause yields a restore_memory op", () => {
    const attr = buildAttr("memory_block");
    const proposal = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });
    expect(proposal.op.kind).toBe("restore_memory");
    const op = proposal.op as { kind: string; memoryBlockId: string };
    expect(op.memoryBlockId).toBe("block-999");
  });

  it("proposal for a skill/adapter cause yields a retire_adapter op", () => {
    const attr = buildAttr("skill_adapter");
    const proposal = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });
    expect(proposal.op.kind).toBe("retire_adapter");
    const op = proposal.op as { kind: string; adapterName: string; adapterVersion?: string };
    expect(op.adapterName).toBe("bad-adapter");
    expect(op.adapterVersion).toBe("1.0.0");
  });

  it("proposal for a routing cause yields a revert_route op with priorModelRef", () => {
    const attr = buildAttr("route_decision");
    const proposal = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });
    expect(proposal.op.kind).toBe("revert_route");
    const op = proposal.op as { kind: string; routeId: string; priorModelRef: string };
    expect(op.routeId).toBe("route-exp");
    expect(op.priorModelRef).toBe("gpt-4o");
  });

  it("proposal fingerprint is deterministic — same op produces same fingerprint", () => {
    const attr = buildAttr("route_decision");
    const p1 = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });
    const p2 = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });
    expect(p1.fingerprint).toBe(p2.fingerprint);
  });

  it("throws when targetCandidateId is not found in the attribution", () => {
    const attr = buildAttr("memory_block");
    expect(() =>
      proposeRollback({ attribution: attr, targetCandidateId: "ca-nonexistent-id" })
    ).toThrow(/not found in attribution/);
  });

  it("includes operator rationale note when provided", () => {
    const attr = buildAttr("memory_block");
    const proposal = proposeRollback({
      attribution: attr,
      targetCandidateId: attr.candidates[0]!.id,
      rationale: "confirmed hallucination from this block"
    });
    expect(proposal.rationale).toContain("confirmed hallucination from this block");
  });

  it("includes the attribution fingerprint in the proposal", () => {
    const attr = buildAttr("skill_adapter");
    const proposal = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });
    expect(proposal.attributionFingerprint).toBe(attr.fingerprint);
  });
});

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

describe("isCausalAttribution / isRollbackProposal type guards", () => {
  it("isCausalAttribution returns true for a valid attribution", () => {
    const attr = attributeRun({ output: makeOutput(), attributedAt: "2026-06-01T00:00:00.000Z" });
    expect(isCausalAttribution(attr)).toBe(true);
  });

  it("isCausalAttribution returns false for arbitrary objects", () => {
    expect(isCausalAttribution(null)).toBe(false);
    expect(isCausalAttribution({ protocol: "other" })).toBe(false);
    expect(isCausalAttribution(42)).toBe(false);
  });

  it("isRollbackProposal returns true for a valid proposal", () => {
    const attr = attributeRun({
      output: makeOutput(),
      attributedAt: "2026-06-01T00:00:00.000Z",
      memoryReads: [makeMemoryRead()]
    });
    const proposal = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });
    expect(isRollbackProposal(proposal)).toBe(true);
  });

  it("isRollbackProposal returns false for arbitrary objects", () => {
    expect(isRollbackProposal(null)).toBe(false);
    expect(isRollbackProposal({ protocol: "omega-rollback-proposal/v0" })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Trace extractor helpers
// ---------------------------------------------------------------------------

describe("extractMemoryReadsFromTrace", () => {
  function makeTraceEvent(overrides: Partial<TraceEvent> = {}): TraceEvent {
    return {
      id: "evt-001",
      traceId: "trace-001",
      runId: "run-001",
      kind: "memory.recalled",
      timestamp: "2026-06-01T00:00:00.000Z",
      data: {
        memoryBlockId: "mem-001",
        scope: "agent",
        score: 0.75
      },
      ...overrides
    };
  }

  it("extracts memory reads from memory.recalled events", () => {
    const reads = extractMemoryReadsFromTrace([makeTraceEvent()]);
    expect(reads).toHaveLength(1);
    expect(reads[0]!.memoryBlockId).toBe("mem-001");
    expect(reads[0]!.scope).toBe("agent");
    expect(reads[0]!.retrievalScore).toBe(0.75);
  });

  it("skips events that are not memory.recalled", () => {
    const reads = extractMemoryReadsFromTrace([
      makeTraceEvent({ kind: "tool.finished", data: {} })
    ]);
    expect(reads).toHaveLength(0);
  });

  it("skips events missing memoryBlockId or scope", () => {
    const reads = extractMemoryReadsFromTrace([
      makeTraceEvent({ data: { score: 0.5 } })  // missing memoryBlockId + scope
    ]);
    expect(reads).toHaveLength(0);
  });

  it("defaults retrievalScore to 0.5 when score is absent", () => {
    const reads = extractMemoryReadsFromTrace([
      makeTraceEvent({ data: { memoryBlockId: "mem-x", scope: "session" } })
    ]);
    expect(reads[0]!.retrievalScore).toBe(0.5);
  });
});

describe("extractSkillAdapterUsesFromTrace", () => {
  function makeToolFinishedEvent(overrides: Partial<TraceEvent> = {}): TraceEvent {
    return {
      id: "evt-tool-001",
      traceId: "trace-001",
      runId: "run-001",
      kind: "tool.finished",
      timestamp: "2026-06-01T00:00:00.000Z",
      data: {
        skillAdapter: "ocr-adapter",
        adapterVersion: "1.2.3",
        ok: true
      },
      ...overrides
    };
  }

  it("extracts skill/adapter uses from tool.finished events with skillAdapter field", () => {
    const uses = extractSkillAdapterUsesFromTrace([makeToolFinishedEvent()]);
    expect(uses).toHaveLength(1);
    expect(uses[0]!.name).toBe("ocr-adapter");
    expect(uses[0]!.version).toBe("1.2.3");
    expect(uses[0]!.errorResult).toBeUndefined();
  });

  it("sets errorResult=true when ok=false", () => {
    const uses = extractSkillAdapterUsesFromTrace([
      makeToolFinishedEvent({ data: { skillAdapter: "broken-adapter", ok: false } })
    ]);
    expect(uses[0]!.errorResult).toBe(true);
  });

  it("skips tool.finished events without skillAdapter field", () => {
    const uses = extractSkillAdapterUsesFromTrace([
      makeToolFinishedEvent({ data: { ok: true } })
    ]);
    expect(uses).toHaveLength(0);
  });
});

describe("extractRouteDecisionsFromTrace", () => {
  function makeRouteEvent(overrides: Partial<TraceEvent> = {}): TraceEvent {
    return {
      id: "evt-route-001",
      traceId: "trace-001",
      runId: "run-001",
      kind: "model.route.policy_applied",
      timestamp: "2026-06-01T00:00:00.000Z",
      data: {
        routeId: "route-policy-001",
        selectedModel: "gpt-4o-mini",
        priorModelRef: "gpt-4o",
        nonDefault: true
      },
      ...overrides
    };
  }

  it("extracts routing decisions from model.route.policy_applied events", () => {
    const decisions = extractRouteDecisionsFromTrace([makeRouteEvent()]);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.routeId).toBe("route-policy-001");
    expect(decisions[0]!.selectedModel).toBe("gpt-4o-mini");
    expect(decisions[0]!.priorModelRef).toBe("gpt-4o");
    expect(decisions[0]!.nonDefault).toBe(true);
  });

  it("skips events missing routeId or selectedModel", () => {
    const decisions = extractRouteDecisionsFromTrace([
      makeRouteEvent({ data: { priorModelRef: "gpt-4o" } })
    ]);
    expect(decisions).toHaveLength(0);
  });

  it("defaults priorModelRef to 'baseline' when absent", () => {
    const decisions = extractRouteDecisionsFromTrace([
      makeRouteEvent({ data: { routeId: "r1", selectedModel: "gpt-x" } })
    ]);
    expect(decisions[0]!.priorModelRef).toBe("baseline");
  });
});

// ---------------------------------------------------------------------------
// End-to-end: trace extraction → attribution → rollback proposal
// ---------------------------------------------------------------------------

describe("end-to-end: extract from trace → attributeRun → proposeRollback", () => {
  it("attributes a bad output from raw trace events and produces a governed rollback proposal", () => {
    const traceEvents: TraceEvent[] = [
      {
        id: "evt-mem-1",
        traceId: "trace-e2e",
        runId: "run-e2e",
        kind: "memory.recalled",
        timestamp: "2026-06-01T00:00:00.000Z",
        data: { memoryBlockId: "mem-stale-001", scope: "session", score: 0.9 }
      },
      {
        id: "evt-tool-1",
        traceId: "trace-e2e",
        runId: "run-e2e",
        kind: "tool.finished",
        timestamp: "2026-06-01T00:00:01.000Z",
        data: { skillAdapter: "legacy-nlp", adapterVersion: "0.9.1", ok: false }
      },
      {
        id: "evt-route-1",
        traceId: "trace-e2e",
        runId: "run-e2e",
        kind: "model.route.policy_applied",
        timestamp: "2026-06-01T00:00:02.000Z",
        data: { routeId: "route-cheap", selectedModel: "gpt-3.5", priorModelRef: "gpt-4o", nonDefault: true }
      }
    ];

    const output = makeOutput({ id: "run-e2e", traceId: "trace-e2e" });

    const memReads = extractMemoryReadsFromTrace(traceEvents);
    const adapterUses = extractSkillAdapterUsesFromTrace(traceEvents);
    const routeDecisions = extractRouteDecisionsFromTrace(traceEvents);

    const attr = attributeRun({
      output,
      attributedAt: "2026-06-01T00:00:05.000Z",
      memoryReads: memReads,
      skillAdapterUses: adapterUses,
      routeDecisions: routeDecisions
    });

    // Error-adapter (0.85) > non-default route (0.75) > high-retrieval memory (0.9, no recall-boost = 0.9)
    // NOTE: memory retrieval score 0.9 > 0.85 if no recalled match
    // The output does NOT include memoriesRecalled, so the recall boost doesn't apply.
    // Expected order: memory(0.9) > error-adapter(0.85) > non-default-route(0.75)
    expect(attr.candidates).toHaveLength(3);
    expect(attr.candidates[0]!.kind).toBe("memory_block");
    expect(attr.candidates[1]!.kind).toBe("skill_adapter");
    expect(attr.candidates[2]!.kind).toBe("route_decision");

    // Propose rollback for the top cause
    const proposal = proposeRollback({ attribution: attr, targetCandidateId: attr.candidates[0]!.id });
    expect(proposal.applied).toBe(false);
    expect(proposal.irreversible).toBe(false);
    expect(proposal.op.kind).toBe("restore_memory");
    expect((proposal.op as { memoryBlockId: string }).memoryBlockId).toBe("mem-stale-001");

    // Propose rollback for the adapter
    const adapterProposal = proposeRollback({
      attribution: attr,
      targetCandidateId: attr.candidates[1]!.id,
      rationale: "adapter is deprecated"
    });
    expect(adapterProposal.op.kind).toBe("retire_adapter");
    expect((adapterProposal.op as { adapterName: string }).adapterName).toBe("legacy-nlp");
    expect(adapterProposal.rationale).toContain("adapter is deprecated");
  });
});

// ---------------------------------------------------------------------------
// F-059: the runtime's aggregate memory.recalled payload
// ---------------------------------------------------------------------------

describe("extractMemoryReadsFromTrace — the runtime's aggregate memory.recalled payload", () => {
  function recalled(data: TraceEvent["data"]): TraceEvent {
    return {
      id: "evt-recall",
      traceId: "trace-agg",
      runId: "run-agg",
      kind: "memory.recalled",
      timestamp: "2026-06-01T00:00:00.000Z",
      data
    };
  }

  it("a real OmegaRuntime run that recalls one memory yields a memory-block candidate", async () => {
    const memory = new InMemoryMemoryStore();
    const stored = await memory.put({
      content: "Ada prefers the title Countess",
      scope: "agent",
      agentId: "greeter-mem",
      kind: "semantic",
      importance: 0.9,
      tags: []
    });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), memory, trace });
    const agent = parseAgentSpec({
      id: "greeter-mem",
      name: "Greeter",
      instructions: "Greet.",
      model: "echo",
      memory: { enabled: true, scopes: ["agent"], kinds: ["semantic"], topK: 4 }
    });
    const output = await runtime.run(agent, { input: "greet Ada" });
    expect((output.memoriesRecalled ?? []).map((record) => record.id)).toEqual([stored.id]);

    const events = await trace.list(output.traceId);
    const reads = extractMemoryReadsFromTrace(events);
    expect(reads.map((read) => [read.memoryBlockId, read.scope])).toEqual([[stored.id, "agent"]]);

    const attribution = attributeRun({ output, memoryReads: reads, traceEvents: events });
    const memoryCandidates = attribution.candidates.filter((candidate) => candidate.kind === "memory_block");
    expect(memoryCandidates.length).toBeGreaterThanOrEqual(1);
    expect(memoryCandidates[0]!.artifactId).toBe(stored.id);
    expect(memoryCandidates[0]!.rollbackRef).toMatchObject({ opKind: "restore_memory", targetId: stored.id, secondaryRef: "agent" });
    const proposal = proposeRollback({ attribution, targetCandidateId: memoryCandidates[0]!.id });
    expect(proposal.op).toMatchObject({ kind: "restore_memory", memoryBlockId: stored.id, scope: "agent" });
  });

  it("reads per-entry id, scope and score from contextPack entries and blocks", () => {
    const reads = extractMemoryReadsFromTrace([
      recalled({
        memoryIds: ["mem-a", "mem-b"],
        blockIds: ["blk-1"],
        scopes: ["agent", "user"],
        contextPack: {
          entries: [
            { memoryId: "mem-a", scope: "agent", score: 0.4 },
            { memoryId: "mem-b", scope: "user", score: 0.7 }
          ],
          blocks: [{ blockId: "blk-1", scope: "workspace" }]
        }
      })
    ]);
    expect(reads).toEqual([
      { eventId: "evt-recall", memoryBlockId: "mem-a", scope: "agent", retrievalScore: 0.4 },
      { eventId: "evt-recall", memoryBlockId: "mem-b", scope: "user", retrievalScore: 0.7 },
      { eventId: "evt-recall", memoryBlockId: "blk-1", scope: "workspace", retrievalScore: 0.5 }
    ]);
  });

  it("falls back to memoryIds/blockIds when the single searched scope names every entry's scope", () => {
    const reads = extractMemoryReadsFromTrace([recalled({ memoryIds: ["mem-a"], blockIds: ["blk-1"], scopes: ["agent"] })]);
    expect(reads.map((read) => [read.memoryBlockId, read.scope, read.retrievalScore])).toEqual([
      ["mem-a", "agent", 0.5],
      ["blk-1", "agent", 0.5]
    ]);
  });

  it("does not guess a scope when several scopes were searched and no per-entry scope was recorded", () => {
    expect(extractMemoryReadsFromTrace([recalled({ memoryIds: ["mem-a"], scopes: ["agent", "user"] })])).toEqual([]);
  });

  it("an empty recall yields no reads", () => {
    expect(extractMemoryReadsFromTrace([recalled({ count: 0, memoryIds: [], blockIds: [], scopes: ["agent"] })])).toEqual([]);
  });
});
