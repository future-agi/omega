import { describe, expect, it } from "vitest";
import { rollbackAgentSpecModification } from "./agent-self-modification.js";
import {
  deriveAgentSpecModificationSignalsFromTrace,
  OMEGA_SELF_IMPROVING_AGENT_PROTOCOL,
  selfImproveAgentSpec
} from "./self-improving-agent.js";
import type { AgentSpec, OmegaHoldoutResult, TraceEvent } from "./types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const AT = "2026-06-14T00:00:00.000Z";

function baseSpec(overrides: Partial<AgentSpec> = {}): AgentSpec {
  return {
    id: "agent_si",
    name: "Self-Improving Agent",
    instructions: "Be helpful.",
    model: "openai:gpt-4o-mini",
    tools: ["alpha"],
    ...overrides
  };
}

function makeEvent(kind: TraceEvent["kind"], data: Record<string, unknown>): TraceEvent {
  return {
    id: `evt_${kind}_${Math.random().toString(36).slice(2)}`,
    traceId: "trace_001",
    runId: "run_001",
    kind,
    timestamp: AT,
    data
  };
}

/** A holdout where the candidate improves 1 task without regressions → gate promotes. */
function promotingHoldout(): {
  baseline: Record<string, OmegaHoldoutResult>;
  candidate: Record<string, OmegaHoldoutResult>;
} {
  return {
    baseline: { t1: { passed: true }, t2: { passed: false } },
    candidate: { t1: { passed: true }, t2: { passed: true } }
  };
}

/** A holdout where the candidate regresses → gate rejects. */
function rejectingHoldout(): {
  baseline: Record<string, OmegaHoldoutResult>;
  candidate: Record<string, OmegaHoldoutResult>;
} {
  return {
    baseline: { t1: { passed: true }, t2: { passed: false } },
    candidate: { t1: { passed: false }, t2: { passed: true } } // net=0, regressed t1
  };
}

// ---------------------------------------------------------------------------
// deriveAgentSpecModificationSignalsFromTrace
// ---------------------------------------------------------------------------

describe("deriveAgentSpecModificationSignalsFromTrace", () => {
  it('aggregates tool.finished ok:false into toolFailures by tool name', () => {
    const events: TraceEvent[] = [
      makeEvent("tool.finished", { name: "alpha", ok: false }),
      makeEvent("tool.finished", { name: "alpha", ok: false }),
      makeEvent("tool.finished", { name: "alpha", ok: false }),
      makeEvent("tool.finished", { name: "beta", ok: true }),  // success — should not count
      makeEvent("tool.finished", { name: "beta", ok: false }) // beta fails once
    ];

    const signals = deriveAgentSpecModificationSignalsFromTrace(events);

    expect(signals.toolFailures?.["alpha"]).toBe(3);
    expect(signals.toolFailures?.["beta"]).toBe(1);
  });

  it("omits toolFailures when all tools succeed", () => {
    const events: TraceEvent[] = [
      makeEvent("tool.finished", { name: "alpha", ok: true }),
      makeEvent("tool.finished", { name: "beta", ok: true })
    ];
    const signals = deriveAgentSpecModificationSignalsFromTrace(events);
    expect(signals.toolFailures).toBeUndefined();
  });

  it("computes toolCallsPerTurn as tool.started / model.requested", () => {
    const events: TraceEvent[] = [
      makeEvent("model.requested", {}),
      makeEvent("model.requested", {}),
      makeEvent("tool.started", { name: "alpha" }),
      makeEvent("tool.started", { name: "alpha" }),
      makeEvent("tool.started", { name: "alpha" }),
      makeEvent("tool.started", { name: "alpha" })
    ];
    const signals = deriveAgentSpecModificationSignalsFromTrace(events);
    expect(signals.toolCallsPerTurn).toBe(2); // 4 tool calls / 2 model requests
  });

  it("omits toolCallsPerTurn when there are no model.requested events", () => {
    const events: TraceEvent[] = [makeEvent("tool.started", { name: "alpha" })];
    const signals = deriveAgentSpecModificationSignalsFromTrace(events);
    expect(signals.toolCallsPerTurn).toBeUndefined();
  });

  it("is deterministic: toEqual-stable on repeat with same events", () => {
    const events: TraceEvent[] = [
      makeEvent("tool.finished", { name: "alpha", ok: false }),
      makeEvent("tool.finished", { name: "alpha", ok: false }),
      makeEvent("tool.finished", { name: "alpha", ok: false }),
      makeEvent("model.requested", {}),
      makeEvent("tool.started", { name: "alpha" })
    ];
    const s1 = deriveAgentSpecModificationSignalsFromTrace(events);
    const s2 = deriveAgentSpecModificationSignalsFromTrace(events);
    expect(s1).toEqual(s2);
    expect(s1.toolFailures?.["alpha"]).toBe(3);
  });

  it("returns empty signals for empty trace", () => {
    const signals = deriveAgentSpecModificationSignalsFromTrace([]);
    expect(signals.toolFailures).toBeUndefined();
    expect(signals.toolCallsPerTurn).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// selfImproveAgentSpec — end-to-end governed self-modification
// ---------------------------------------------------------------------------

describe("selfImproveAgentSpec", () => {
  it("DEFAULT-OFF: empty criteria yields no proposal changes and no improvedSpec", () => {
    const spec = baseSpec();
    const signals = { toolFailures: { alpha: 99 } };
    const outcome = selfImproveAgentSpec({
      spec,
      signals,
      criteria: {}, // no thresholds set → default-OFF
      gateInput: { baseline: {}, candidate: {}, at: AT },
      proposedAt: AT
    });
    expect(outcome.protocol).toBe(OMEGA_SELF_IMPROVING_AGENT_PROTOCOL);
    expect(outcome.proposal.changes).toHaveLength(0);
    expect(outcome.improvedSpec).toBeUndefined();
    expect(outcome.applied).toBeUndefined();
  });

  it("END-TO-END PROMOTE: agent modifies its OWN tools from its own failure signals", () => {
    const spec = baseSpec(); // tools: ["alpha"]
    // Signals derived from a real run: "alpha" failed 3 times
    const signals = { toolFailures: { alpha: 3 } };
    const criteria = {
      toolFailureThreshold: 2,
      fallbackTools: { alpha: "alpha_fallback" }
    };
    const { baseline, candidate } = promotingHoldout();

    const outcome = selfImproveAgentSpec({
      spec,
      signals,
      criteria,
      gateInput: { baseline, candidate, at: AT },
      proposedAt: AT
    });

    // A change was proposed
    expect(outcome.proposal.changes.length).toBeGreaterThan(0);

    // Gate PROMOTED — improvedSpec must exist
    expect(outcome.applied?.decision).toBe("promote");
    expect(outcome.improvedSpec).toBeDefined();

    // The agent modified its OWN spec: alpha_fallback is now in the tools list
    expect(outcome.improvedSpec?.tools).toContain("alpha_fallback");

    // The ORIGINAL tools are still there too
    expect(outcome.improvedSpec?.tools).toContain("alpha");
  });

  it("REVERSIBLE: rollbackAgentSpecModification restores the original tools after promotion", () => {
    const spec = baseSpec(); // tools: ["alpha"]
    const originalTools = [...(spec.tools ?? [])];

    const signals = { toolFailures: { alpha: 3 } };
    const criteria = {
      toolFailureThreshold: 2,
      fallbackTools: { alpha: "alpha_fallback" }
    };
    const { baseline, candidate } = promotingHoldout();

    const outcome = selfImproveAgentSpec({
      spec,
      signals,
      criteria,
      gateInput: { baseline, candidate, at: AT },
      proposedAt: AT
    });

    expect(outcome.applied?.decision).toBe("promote");
    expect(outcome.improvedSpec?.tools).toContain("alpha_fallback");

    // ROLLBACK using the applied ref
    const restored = rollbackAgentSpecModification(outcome.applied!);

    // Restored tools must equal original exactly
    expect(restored.tools).toEqual(originalTools);
    expect(restored.tools).not.toContain("alpha_fallback");
  });

  it("GOVERNED/REJECT: gate rejection yields applied.decision=reject and no improvedSpec", () => {
    const spec = baseSpec();
    const signals = { toolFailures: { alpha: 3 } };
    const criteria = {
      toolFailureThreshold: 2,
      fallbackTools: { alpha: "alpha_fallback" }
    };
    const { baseline, candidate } = rejectingHoldout();

    const outcome = selfImproveAgentSpec({
      spec,
      signals,
      criteria,
      gateInput: { baseline, candidate, at: AT },
      proposedAt: AT
    });

    // Proposal was non-empty (criterion crossed)
    expect(outcome.proposal.changes.length).toBeGreaterThan(0);

    // Gate REJECTED — no spec change
    expect(outcome.applied?.decision).toBe("reject");
    expect(outcome.improvedSpec).toBeUndefined();
  });

  it("DETERMINISM: identical inputs produce identical outcomes (toEqual-stable)", () => {
    const spec = baseSpec();
    const signals = { toolFailures: { alpha: 3 } };
    const criteria = {
      toolFailureThreshold: 2,
      fallbackTools: { alpha: "alpha_fallback" }
    };
    const { baseline, candidate } = promotingHoldout();

    const input = {
      spec,
      signals,
      criteria,
      gateInput: { baseline, candidate, at: AT },
      proposedAt: AT
    };

    const o1 = selfImproveAgentSpec(input);
    const o2 = selfImproveAgentSpec(input);

    expect(o1.proposal.fingerprint).toBe(o2.proposal.fingerprint);
    expect(o1.applied?.fingerprint).toBe(o2.applied?.fingerprint);
    expect(o1.improvedSpec).toEqual(o2.improvedSpec);
  });

  it("does not gate when proposal has zero changes (no wasted holdout runs)", () => {
    const spec = baseSpec();
    const signals = { toolFailures: { alpha: 1 } }; // below threshold
    const criteria = { toolFailureThreshold: 5, fallbackTools: { alpha: "alpha_fallback" } };

    const outcome = selfImproveAgentSpec({
      spec,
      signals,
      criteria,
      // gate inputs are irrelevant here — gate should not be consulted
      gateInput: { baseline: {}, candidate: {}, at: AT },
      proposedAt: AT
    });

    expect(outcome.proposal.changes).toHaveLength(0);
    expect(outcome.applied).toBeUndefined();
    expect(outcome.improvedSpec).toBeUndefined();
  });

  it("composes signal derivation + self-improvement into a full pipeline", () => {
    // Simulate a trace from a real run where "alpha" failed 3 times
    const traceEvents: TraceEvent[] = [
      makeEvent("model.requested", {}),
      makeEvent("tool.started", { name: "alpha" }),
      makeEvent("tool.finished", { name: "alpha", ok: false }),
      makeEvent("tool.started", { name: "alpha" }),
      makeEvent("tool.finished", { name: "alpha", ok: false }),
      makeEvent("tool.started", { name: "alpha" }),
      makeEvent("tool.finished", { name: "alpha", ok: false })
    ];

    const spec = baseSpec();
    const signals = deriveAgentSpecModificationSignalsFromTrace(traceEvents);
    expect(signals.toolFailures?.["alpha"]).toBe(3); // the KEY assertion: signals reflect the trace

    const { baseline, candidate } = promotingHoldout();
    const outcome = selfImproveAgentSpec({
      spec,
      signals,
      criteria: {
        toolFailureThreshold: 2,
        fallbackTools: { alpha: "alpha_fallback" }
      },
      gateInput: { baseline, candidate, at: AT },
      proposedAt: AT
    });

    // The agent modified its OWN spec from its OWN failure signals — the critical assertion
    expect(outcome.applied?.decision).toBe("promote");
    expect(outcome.improvedSpec?.tools).toContain("alpha_fallback");
  });
});

// ---------------------------------------------------------------------------
// learning.promoteAfter (pkg:125): promoted only after N qualifying comparisons
// ---------------------------------------------------------------------------

describe("selfImproveAgentSpec — learning.promoteAfter", () => {
  const signals = { toolFailures: { alpha: 5 } };
  const criteria = { toolFailureThreshold: 3, fallbackTools: { alpha: "alpha_fallback" } };

  it("holds a change until its promoteAfter-th passing run, then promotes it", () => {
    const spec = baseSpec({ learning: { mode: "automatic", promoteAfter: 2 } });
    const first = selfImproveAgentSpec({ spec, signals, criteria, gateInput: { ...promotingHoldout(), at: AT }, proposedAt: AT });
    expect(first.applied?.gate.decision).toBe("promote");
    expect(first.applied?.decision).toBe("reject");
    expect(first.applied?.passingRuns).toEqual({ required: 2, counted: 1 });
    expect(first.improvedSpec).toBeUndefined();

    // A failing run in between does not count.
    const failed = selfImproveAgentSpec({
      spec, signals, criteria, gateInput: { ...rejectingHoldout(), at: AT, priorAttempts: [first.applied!] }, proposedAt: AT
    });
    expect(failed.improvedSpec).toBeUndefined();
    expect(failed.applied?.passingRuns).toEqual({ required: 2, counted: 1 });

    const second = selfImproveAgentSpec({
      spec, signals, criteria, gateInput: { ...promotingHoldout(), at: AT, priorAttempts: [first.applied!, failed.applied!] }, proposedAt: AT
    });
    expect(second.applied?.decision).toBe("promote");
    expect(second.improvedSpec?.tools).toContain("alpha_fallback");
    expect(second.applied?.passingRuns).toEqual({ required: 2, counted: 2 });
  });

  it("leaves a spec without promoteAfter (or promoteAfter: 1) promoting on the first passing run, unchanged", () => {
    for (const learning of [undefined, { mode: "automatic" as const, promoteAfter: 1 }]) {
      const spec = baseSpec(learning !== undefined ? { learning } : {});
      const outcome = selfImproveAgentSpec({ spec, signals, criteria, gateInput: { ...promotingHoldout(), at: AT }, proposedAt: AT });
      expect(outcome.applied?.decision).toBe("promote");
      expect(outcome.applied && "passingRuns" in outcome.applied).toBe(false);
    }
  });
});
