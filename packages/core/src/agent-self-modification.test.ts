import { describe, expect, it } from "vitest";
import {
  applyAgentSpecModification,
  isAppliedAgentSpecModification,
  isAgentSpecModificationProposal,
  OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
  proposeAgentSpecModification,
  rollbackAgentSpecModification,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationSignals
} from "./agent-self-modification.js";
import { attributeRun } from "./causal-attribution.js";
import type { AgentSpec, OmegaHoldoutResult, RunOutput } from "./types.js";

const AT = "2026-06-14T00:00:00.000Z";

describe("self-modification passing-run gate", () => {
  it("keeps a promoteAfter: 3 proposal unchanged until three qualifying comparisons", () => {
    const spec = baseSpec({ learning: { mode: "automatic", promoteAfter: 3 } });
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const first = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT });
    expect(first.decision).toBe("reject");
    expect(first.spec).toEqual(spec);
    const second = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT, priorAttempts: [first] });
    expect(second.decision).toBe("reject");
    const third = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT, priorAttempts: [first, second] });
    expect(third.decision).toBe("promote");
    expect(third.spec.tools).toContain("search_fallback");
    expect(rollbackAgentSpecModification(third)).toEqual(spec);
  });

  it("counts only qualifying, distinct attempts for this proposal and still rejects regressions", () => {
    const spec = baseSpec({ learning: { mode: "automatic", promoteAfter: 3 } });
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const first = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT });
    const regressed = applyAgentSpecModification(spec, proposal, { ...regressingHoldout(), at: AT });
    expect(applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), priorAttempts: [first, first, regressed] }).decision).toBe("reject");
    const second = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), priorAttempts: [first], at: AT });
    expect(applyAgentSpecModification(spec, proposal, { ...regressingHoldout(), priorAttempts: [first, second] }).decision).toBe("reject");
  });
});

function baseSpec(overrides: Partial<AgentSpec> = {}): AgentSpec {
  return {
    id: "agent_x",
    name: "Agent X",
    instructions: "You are a careful assistant.",
    model: "openai:gpt-4o-mini",
    tools: ["search", "fetch"],
    ...overrides
  };
}

const FULL_CRITERIA: AgentSpecModificationCriteria = {
  toolFailureThreshold: 3,
  fallbackTools: { search: "search_fallback", fetch: "fetch_fallback" },
  errorClassThreshold: 2,
  instructionGuards: { json_parse_error: "Always validate JSON before parsing it." },
  latencyMsThreshold: 5000,
  fasterModel: "openai:gpt-4o-mini-fast",
  toolConcurrencyThreshold: 3,
  targetToolConcurrency: 4,
  failFastThreshold: 5
};

// A held-out result set: candidate fixes one failing task without regressing any passing one.
function qualifyingHoldout(): { baseline: Record<string, OmegaHoldoutResult>; candidate: Record<string, OmegaHoldoutResult> } {
  return {
    baseline: { t1: { passed: true }, t2: { passed: false }, t3: { passed: true } },
    candidate: { t1: { passed: true }, t2: { passed: true }, t3: { passed: true } }
  };
}

// A regressing result set: candidate fixes one but breaks a previously-passing task.
function regressingHoldout(): { baseline: Record<string, OmegaHoldoutResult>; candidate: Record<string, OmegaHoldoutResult> } {
  return {
    baseline: { t1: { passed: true }, t2: { passed: false }, t3: { passed: true } },
    candidate: { t1: { passed: false }, t2: { passed: true }, t3: { passed: true } }
  };
}

describe("proposeAgentSpecModification — criterion targets the right field", () => {
  it("adds a fallback tool when a tool fails ≥ threshold (targets spec.tools)", () => {
    const signals: AgentSpecModificationSignals = { toolFailures: { search: 4 } };
    const proposal = proposeAgentSpecModification(baseSpec(), signals, FULL_CRITERIA, { proposedAt: AT });

    const change = proposal.changes.find((c) => c.kind === "add_fallback_tool");
    expect(change).toBeDefined();
    expect(change!.field).toBe("tools");
    expect(change!.detail).toMatchObject({ kind: "add_fallback_tool", primaryTool: "search", fallbackTool: "search_fallback" });
    expect(change!.observed).toBe(4);
    expect(change!.threshold).toBe(3);
    expect(isAgentSpecModificationProposal(proposal)).toBe(true);
    expect(proposal.protocol).toBe(OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL);
  });

  it("does NOT add a fallback when failures are below threshold", () => {
    const signals: AgentSpecModificationSignals = { toolFailures: { search: 2 } };
    const proposal = proposeAgentSpecModification(baseSpec(), signals, FULL_CRITERIA, { proposedAt: AT });
    expect(proposal.changes.some((c) => c.kind === "add_fallback_tool")).toBe(false);
  });

  it("does NOT add a fallback that already exists on the spec", () => {
    const signals: AgentSpecModificationSignals = { toolFailures: { search: 9 } };
    const spec = baseSpec({ tools: ["search", "search_fallback"] });
    const proposal = proposeAgentSpecModification(spec, signals, FULL_CRITERIA, { proposedAt: AT });
    expect(proposal.changes.some((c) => c.kind === "add_fallback_tool")).toBe(false);
  });

  it("appends a guardrail instruction on a recurring error class (targets spec.instructions)", () => {
    const signals: AgentSpecModificationSignals = { errorClasses: { json_parse_error: 3 } };
    const proposal = proposeAgentSpecModification(baseSpec(), signals, FULL_CRITERIA, { proposedAt: AT });
    const change = proposal.changes.find((c) => c.kind === "append_instruction");
    expect(change).toBeDefined();
    expect(change!.field).toBe("instructions");
    expect(change!.detail).toMatchObject({ kind: "append_instruction", errorClass: "json_parse_error" });
  });

  it("adjusts the model route on high latency (targets spec.model)", () => {
    const signals: AgentSpecModificationSignals = { latencyMsP95: 8000 };
    const proposal = proposeAgentSpecModification(baseSpec(), signals, FULL_CRITERIA, { proposedAt: AT });
    const change = proposal.changes.find((c) => c.kind === "adjust_model_route");
    expect(change).toBeDefined();
    expect(change!.field).toBe("model");
    expect(change!.detail).toMatchObject({ kind: "adjust_model_route", fromModel: "openai:gpt-4o-mini", toModel: "openai:gpt-4o-mini-fast" });
  });

  it("raises toolConcurrency when fan-out is high (targets spec.toolConcurrency)", () => {
    const signals: AgentSpecModificationSignals = { toolCallsPerTurn: 6 };
    const proposal = proposeAgentSpecModification(baseSpec(), signals, FULL_CRITERIA, { proposedAt: AT });
    const change = proposal.changes.find((c) => c.kind === "adjust_tool_concurrency");
    expect(change).toBeDefined();
    expect(change!.field).toBe("toolConcurrency");
    expect(change!.detail).toMatchObject({ kind: "adjust_tool_concurrency", from: undefined, to: 4 });
  });

  it("tightens reliability to fail_fast for a chronically-failing tool (targets reliabilityPolicy)", () => {
    const signals: AgentSpecModificationSignals = { toolFailures: { fetch: 7 } };
    const proposal = proposeAgentSpecModification(baseSpec(), signals, FULL_CRITERIA, { proposedAt: AT });
    const change = proposal.changes.find((c) => c.kind === "tighten_reliability");
    expect(change).toBeDefined();
    expect(change!.field).toBe("reliabilityPolicy");
    expect(change!.detail).toMatchObject({ kind: "tighten_reliability", tool: "fetch", disposition: "fail_fast" });
  });

  it("emits no changes when nothing crosses a criterion (still a valid artifact)", () => {
    const proposal = proposeAgentSpecModification(baseSpec(), {}, FULL_CRITERIA, { proposedAt: AT });
    expect(proposal.changes).toHaveLength(0);
    expect(proposal.summary).toContain("no modification");
    expect(isAgentSpecModificationProposal(proposal)).toBe(true);
  });

  it("is deterministic: same inputs ⟹ same fingerprint", () => {
    const signals: AgentSpecModificationSignals = { toolFailures: { search: 4, fetch: 6 }, errorClasses: { json_parse_error: 5 } };
    const a = proposeAgentSpecModification(baseSpec(), signals, FULL_CRITERIA, { proposedAt: AT });
    const b = proposeAgentSpecModification(baseSpec(), signals, FULL_CRITERIA, { proposedAt: AT });
    expect(a.fingerprint).toBe(b.fingerprint);
  });

  it("grounds the proposal in a causal attribution when supplied (why this change)", () => {
    const output: RunOutput = { id: "run_1", traceId: "trace_1" } as RunOutput;
    const attribution = attributeRun({
      output,
      attributedAt: AT,
      skillAdapterUses: [{ eventId: "ev1", name: "search", errorResult: true }]
    });
    const signals: AgentSpecModificationSignals = { toolFailures: { search: 4 }, attribution };
    const proposal = proposeAgentSpecModification(baseSpec(), signals, FULL_CRITERIA, { proposedAt: AT });
    const change = proposal.changes.find((c) => c.kind === "add_fallback_tool");
    expect(change!.attributionRef).toBeDefined();
    expect(change!.attributionRef!.fingerprint).toBe(attribution.fingerprint);
    expect(change!.attributionRef!.causeArtifactId).toBe("search");
  });
});

describe("applyAgentSpecModification — gate-governed, the new spec reflects the change", () => {
  it("PROMOTES a qualifying change and the returned spec carries the new tool", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const applied = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT });

    expect(applied.decision).toBe("promote");
    expect(applied.gate.decision).toBe("promote");
    expect(applied.spec.tools).toContain("search_fallback");
    // original spec was not mutated
    expect(spec.tools).not.toContain("search_fallback");
    expect(isAppliedAgentSpecModification(applied)).toBe(true);
    expect(applied.gate.protocol).toBe("omega-adaptation-promotion-gate/v0");
  });

  it("PROMOTES an instruction append and the new spec.instructions contains the sentence", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { errorClasses: { json_parse_error: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const applied = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT });
    expect(applied.decision).toBe("promote");
    expect(applied.spec.instructions).toContain("Always validate JSON before parsing it.");
    expect(applied.spec.instructions.startsWith(spec.instructions)).toBe(true);
  });

  it("PROMOTES a reliability tighten and the new spec.reliabilityPolicy sets fail_fast", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { fetch: 9 } }, FULL_CRITERIA, { proposedAt: AT });
    const applied = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT });
    expect(applied.decision).toBe("promote");
    expect(applied.spec.reliabilityPolicy?.perTool?.fetch).toBe("fail_fast");
    expect(spec.reliabilityPolicy).toBeUndefined();
  });

  it("REJECTS a regressing change — spec is UNCHANGED (negative)", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const applied = applyAgentSpecModification(spec, proposal, { ...regressingHoldout(), at: AT });

    expect(applied.decision).toBe("reject");
    expect(applied.gate.decision).toBe("reject");
    expect(applied.gate.regressed).toContain("t1");
    expect(applied.spec.tools).not.toContain("search_fallback");
    // returned spec is the exact prior spec
    expect(applied.spec).toEqual(spec);
  });

  it("REJECTS when there is no net improvement (no holdout task fixed)", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const flat: Record<string, OmegaHoldoutResult> = { t1: { passed: true }, t2: { passed: false } };
    const applied = applyAgentSpecModification(spec, proposal, { baseline: flat, candidate: flat, at: AT });
    expect(applied.decision).toBe("reject");
    expect(applied.spec).toEqual(spec);
  });

  it("fails closed when the proposal baseline fingerprint does not match the spec", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const differentSpec = baseSpec({ instructions: "A different instruction set." });
    expect(() => applyAgentSpecModification(differentSpec, proposal, { ...qualifyingHoldout(), at: AT })).toThrow(/baseline fingerprint/);
  });

  it("is deterministic: same apply ⟹ same applied fingerprint", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const a = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT });
    const b = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT });
    expect(a.fingerprint).toBe(b.fingerprint);
  });
});

describe("rollbackAgentSpecModification — reversible, restores the EXACT prior spec", () => {
  it("restores the exact prior spec after a promoted change", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const applied = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT });
    expect(applied.decision).toBe("promote");
    expect(applied.spec.tools).toContain("search_fallback");

    const restored = rollbackAgentSpecModification(applied);
    expect(restored).toEqual(spec);
    expect(restored.tools).not.toContain("search_fallback");
  });

  it("restores exactly even after a multi-field promotion", () => {
    const spec = baseSpec();
    const signals: AgentSpecModificationSignals = {
      toolFailures: { search: 4, fetch: 9 },
      errorClasses: { json_parse_error: 4 },
      latencyMsP95: 9000,
      toolCallsPerTurn: 8
    };
    const proposal = proposeAgentSpecModification(spec, signals, FULL_CRITERIA, { proposedAt: AT });
    expect(proposal.changes.length).toBeGreaterThan(1);
    const applied = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT });
    expect(applied.decision).toBe("promote");
    // new spec changed multiple fields
    expect(applied.spec.model).toBe("openai:gpt-4o-mini-fast");
    expect(applied.spec.toolConcurrency).toBe(4);

    const restored = rollbackAgentSpecModification(applied);
    expect(restored).toEqual(spec);
    expect(restored.model).toBe("openai:gpt-4o-mini");
    expect(restored.toolConcurrency).toBeUndefined();
  });

  it("rollback on a rejected modification yields the unchanged spec", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const applied = applyAgentSpecModification(spec, proposal, { ...regressingHoldout(), at: AT });
    expect(applied.decision).toBe("reject");
    const restored = rollbackAgentSpecModification(applied);
    expect(restored).toEqual(spec);
  });

  it("fails closed if the rollback ref's prior-spec snapshot is tampered with", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const applied = applyAgentSpecModification(spec, proposal, { ...qualifyingHoldout(), at: AT });
    const tampered = {
      ...applied,
      rollback: { ...applied.rollback, priorSpec: { ...applied.rollback.priorSpec, model: "evil:model" } }
    };
    expect(() => rollbackAgentSpecModification(tampered)).toThrow(/fingerprint mismatch/);
  });
});

describe("applyAgentSpecModification compares scores with the gate's defaults", () => {
  it("rejects a scored candidate against an unscored baseline, and takes no allowOneSidedScores", () => {
    const spec = baseSpec();
    const proposal = proposeAgentSpecModification(spec, { toolFailures: { search: 4 } }, FULL_CRITERIA, { proposedAt: AT });
    const holdout = {
      baseline: { t1: { passed: true }, t2: { passed: false } },
      candidate: { t1: { passed: true, score: 1 }, t2: { passed: true, score: 1 } },
      at: AT
    };
    const withOptIn = { ...holdout, allowOneSidedScores: true };
    for (const applied of [applyAgentSpecModification(spec, proposal, holdout), applyAgentSpecModification(spec, proposal, withOptIn)]) {
      expect(applied.decision).toBe("reject");
      expect(applied.spec).toEqual(spec);
      expect(applied.gate.regressed).toEqual(["t1", "t2"]);
      expect(applied.gate.oneSidedScoreTasks).toEqual(["t1", "t2"]);
      expect(applied.gate.allowOneSidedScores).toBe(false);
      expect(applied.gate.reasons).toContain("task t2: scored on the candidate only, so its score was not compared; counted as regressed");
    }
  });
});
