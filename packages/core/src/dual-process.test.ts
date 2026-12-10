import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DUAL_PROCESS_POLICY,
  OMEGA_DUAL_PROCESS_PROTOCOL,
  createDualProcessRouter,
  executeDualProcess
} from "./dual-process.js";
import type { DualProcessSignal } from "./dual-process.js";

/**
 * Dual-process thinking organ (`omega-dual-process/v0`).
 *
 * Falsifiable controls:
 *   - A novel / high-risk / low-confidence signal routes SLOW.
 *   - A routine / low-risk / high-confidence signal routes FAST.
 *   - executeDualProcess: fast result that PASSES verify → fast path, no escalation.
 *   - executeDualProcess: fast result that FAILS verify → slow path, escalated: true.
 *   - Deterministic: same signal + policy always produces the same routing.
 *   - Default thresholds documented and tested.
 */

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Cheap synchronous stubs. */
const fastStub = vi.fn((_sig: DualProcessSignal) => "fast-result" as const);
const slowStub = vi.fn((_sig: DualProcessSignal, _fast: "fast-result" | undefined) => "slow-result" as const);

const routineSignal: DualProcessSignal = {
  novelty: 0.1,
  confidence: 0.9,
  risk: "low"
};

const novelSignal: DualProcessSignal = {
  novelty: 0.9,
  confidence: 0.9,
  risk: "low"
};

const lowConfSignal: DualProcessSignal = {
  novelty: 0.1,
  confidence: 0.2,
  risk: "low"
};

const highRiskSignal: DualProcessSignal = {
  novelty: 0.1,
  confidence: 0.9,
  risk: "high"
};

const irreversibleSignal: DualProcessSignal = {
  novelty: 0.0,
  confidence: 1.0,
  risk: "irreversible"
};

// ---------------------------------------------------------------------------
// Router: path decisions
// ---------------------------------------------------------------------------

describe("createDualProcessRouter — routing decisions", () => {
  it("carries the correct protocol constant", () => {
    const router = createDualProcessRouter();
    const d = router.route(routineSignal);
    expect(d.protocol).toBe(OMEGA_DUAL_PROCESS_PROTOCOL);
    expect(OMEGA_DUAL_PROCESS_PROTOCOL).toBe("omega-dual-process/v0");
  });

  it("routes FAST for a routine, low-risk, high-confidence signal", () => {
    const router = createDualProcessRouter();
    const d = router.route(routineSignal);
    expect(d.path).toBe("fast");
    expect(d.reason).toBe("routine_low_risk");
  });

  it("routes SLOW when novelty meets the threshold", () => {
    const router = createDualProcessRouter();
    const d = router.route(novelSignal);
    expect(d.path).toBe("slow");
    expect(d.reason).toBe("high_novelty");
  });

  it("routes SLOW exactly at the novelty threshold (>= is inclusive)", () => {
    const router = createDualProcessRouter({ noveltyThreshold: 0.6 });
    const atThreshold = router.route({ novelty: 0.6, confidence: 0.9, risk: "low" });
    const belowThreshold = router.route({ novelty: 0.59, confidence: 0.9, risk: "low" });
    expect(atThreshold.path).toBe("slow");
    expect(belowThreshold.path).toBe("fast");
  });

  it("routes SLOW when confidence is below threshold", () => {
    const router = createDualProcessRouter();
    const d = router.route(lowConfSignal);
    expect(d.path).toBe("slow");
    expect(d.reason).toBe("low_confidence");
  });

  it("does NOT route slow when confidence is absent and escalateOnUnknownConfidence is false (default)", () => {
    const router = createDualProcessRouter();
    const d = router.route({ novelty: 0.1, risk: "low" }); // no confidence
    expect(d.path).toBe("fast");
  });

  it("routes SLOW when confidence absent and escalateOnUnknownConfidence is true", () => {
    const router = createDualProcessRouter({ escalateOnUnknownConfidence: true });
    const d = router.route({ novelty: 0.1, risk: "low" });
    expect(d.path).toBe("slow");
    expect(d.reason).toBe("unknown_confidence_escalate");
  });

  it("routes SLOW for high risk (default policy: escalateOnHighRisk=true)", () => {
    const router = createDualProcessRouter();
    const d = router.route(highRiskSignal);
    expect(d.path).toBe("slow");
    expect(d.reason).toBe("high_risk");
  });

  it("routes FAST for high risk when escalateOnHighRisk is false", () => {
    const router = createDualProcessRouter({ escalateOnHighRisk: false });
    const d = router.route(highRiskSignal);
    expect(d.path).toBe("fast");
  });

  it("routes SLOW for irreversible risk regardless of other signals", () => {
    const router = createDualProcessRouter();
    const d = router.route(irreversibleSignal);
    expect(d.path).toBe("slow");
    expect(d.reason).toBe("irreversible_risk");
  });

  it("irreversible overrides even a fully routine confidence+novelty profile", () => {
    const router = createDualProcessRouter({ escalateOnHighRisk: false });
    // Even if we turned off high-risk escalation, irreversible always escalates.
    const d = router.route({ novelty: 0.0, confidence: 1.0, risk: "irreversible" });
    expect(d.path).toBe("slow");
    expect(d.reason).toBe("irreversible_risk");
  });

  it("routes FAST with budget_constrained reason when costBudget is 0 and no escalation triggers", () => {
    const router = createDualProcessRouter();
    const d = router.route({ novelty: 0.1, confidence: 0.9, risk: "low", costBudget: 0 });
    expect(d.path).toBe("fast");
    expect(d.reason).toBe("budget_constrained");
  });

  it("budget_constrained does NOT override escalation triggers (novelty wins)", () => {
    const router = createDualProcessRouter();
    const d = router.route({ novelty: 0.9, confidence: 0.9, risk: "low", costBudget: 0 });
    expect(d.path).toBe("slow");
    expect(d.reason).toBe("high_novelty");
  });
});

// ---------------------------------------------------------------------------
// Router: escalateOnLowConfidence flag
// ---------------------------------------------------------------------------

describe("createDualProcessRouter — escalateOnLowConfidence flag", () => {
  it("is false when path is slow (no fast result to verify)", () => {
    const router = createDualProcessRouter();
    expect(router.route(novelSignal).escalateOnLowConfidence).toBe(false);
  });

  it("is false when fast with no metacognitiveCheckAvailable", () => {
    const router = createDualProcessRouter();
    expect(router.route(routineSignal).escalateOnLowConfidence).toBe(false);
  });

  it("is true when fast AND metacognitiveCheckAvailable is true", () => {
    const router = createDualProcessRouter();
    const d = router.route({ ...routineSignal, metacognitiveCheckAvailable: true });
    expect(d.path).toBe("fast");
    expect(d.escalateOnLowConfidence).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Router: policy merge and defaults
// ---------------------------------------------------------------------------

describe("createDualProcessRouter — policy defaults", () => {
  it("exposes the resolved policy on every decision", () => {
    const router = createDualProcessRouter();
    const d = router.route(routineSignal);
    expect(d.policy).toEqual(DEFAULT_DUAL_PROCESS_POLICY);
  });

  it("caller overrides merge with defaults (partial override)", () => {
    const router = createDualProcessRouter({ noveltyThreshold: 0.8 });
    const d = router.route(routineSignal);
    expect(d.policy.noveltyThreshold).toBe(0.8);
    expect(d.policy.confidenceThreshold).toBe(DEFAULT_DUAL_PROCESS_POLICY.confidenceThreshold);
  });

  it("is deterministic: same signal always produces same decision", () => {
    const router = createDualProcessRouter();
    const a = router.route(routineSignal);
    const b = router.route(routineSignal);
    expect(a).toEqual(b);
  });
});

// ---------------------------------------------------------------------------
// Executor: direct SLOW path
// ---------------------------------------------------------------------------

describe("executeDualProcess — direct slow path (router decides slow)", () => {
  it("runs only the slow executor when router says slow; slow receives undefined fastResult", async () => {
    const router = createDualProcessRouter();
    const fast = vi.fn(() => "fast" as const);
    const slow = vi.fn((_sig: DualProcessSignal, fast: "fast" | undefined) => {
      expect(fast).toBeUndefined();
      return "slow" as const;
    });

    const { result, record } = await executeDualProcess(novelSignal, router, { fast, slow });

    expect(result).toBe("slow");
    expect(fast).not.toHaveBeenCalled();
    expect(slow).toHaveBeenCalledOnce();

    expect(record.producedBy).toBe("slow");
    expect(record.escalated).toBe(false);
    expect(record.verifyRan).toBe(false);
    expect(record.verifyPassed).toBeUndefined();
    expect(record.protocol).toBe(OMEGA_DUAL_PROCESS_PROTOCOL);
  });

  it("high-risk signal runs slow executor directly", async () => {
    const router = createDualProcessRouter();
    const fast = vi.fn(() => "fast" as const);
    const slow = vi.fn(() => "slow" as const);

    const { result, record } = await executeDualProcess(highRiskSignal, router, { fast, slow });

    expect(result).toBe("slow");
    expect(fast).not.toHaveBeenCalled();
    expect(record.producedBy).toBe("slow");
    expect(record.escalated).toBe(false);
  });

  it("irreversible risk runs slow directly", async () => {
    const router = createDualProcessRouter();
    const fast = vi.fn(() => "fast" as const);
    const slow = vi.fn(() => "slow" as const);

    const { result, record } = await executeDualProcess(irreversibleSignal, router, { fast, slow });

    expect(result).toBe("slow");
    expect(fast).not.toHaveBeenCalled();
    expect(record.routing.reason).toBe("irreversible_risk");
  });
});

// ---------------------------------------------------------------------------
// Executor: fast path without verify
// ---------------------------------------------------------------------------

describe("executeDualProcess — fast path, no verify", () => {
  it("runs only fast executor; returns fast result; escalated=false", async () => {
    const router = createDualProcessRouter();
    const fast = vi.fn(() => "fast" as const);
    const slow = vi.fn(() => "slow" as const);

    const { result, record } = await executeDualProcess(routineSignal, router, { fast, slow });

    expect(result).toBe("fast");
    expect(fast).toHaveBeenCalledOnce();
    expect(slow).not.toHaveBeenCalled();

    expect(record.producedBy).toBe("fast");
    expect(record.escalated).toBe(false);
    expect(record.verifyRan).toBe(false);
    expect(record.verifyPassed).toBeUndefined();
  });

  it("does NOT run verify if escalateOnLowConfidence is false even when verify port is provided", async () => {
    const router = createDualProcessRouter();
    // routineSignal has no metacognitiveCheckAvailable → escalateOnLowConfidence=false
    const verify = vi.fn(() => false); // would fail if called
    const fast = vi.fn(() => "fast" as const);
    const slow = vi.fn(() => "slow" as const);

    const { result, record } = await executeDualProcess(routineSignal, router, { fast, slow, verify });

    expect(result).toBe("fast");
    expect(verify).not.toHaveBeenCalled();
    expect(record.verifyRan).toBe(false);
    expect(record.escalated).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Executor: fast path WITH verify — the two key falsifiable controls
// ---------------------------------------------------------------------------

describe("executeDualProcess — fast path with verify (metacognitive check)", () => {
  const metacogSignal: DualProcessSignal = {
    ...routineSignal,
    metacognitiveCheckAvailable: true // escalateOnLowConfidence = true
  };

  it("CONTROL 1 — verify PASSES: fast result returned, no escalation, slow not called", async () => {
    const router = createDualProcessRouter();
    const fast = vi.fn(() => "fast" as const);
    const slow = vi.fn(() => "slow" as const);
    const verify = vi.fn(() => true); // passes

    const { result, record } = await executeDualProcess(metacogSignal, router, { fast, slow, verify });

    expect(result).toBe("fast");
    expect(fast).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledOnce();
    expect(slow).not.toHaveBeenCalled();

    expect(record.producedBy).toBe("fast");
    expect(record.escalated).toBe(false);
    expect(record.verifyRan).toBe(true);
    expect(record.verifyPassed).toBe(true);
  });

  it("CONTROL 2 — verify FAILS: escalates to slow; slow receives fast result; escalated=true", async () => {
    const router = createDualProcessRouter();
    const fast = vi.fn(() => "fast" as const);
    const slow = vi.fn((_sig: DualProcessSignal, prev: "fast" | undefined) => {
      // slow receives the prior fast result as context
      expect(prev).toBe("fast");
      return "slow" as const;
    });
    const verify = vi.fn(() => false); // FAILS

    const { result, record } = await executeDualProcess(metacogSignal, router, { fast, slow, verify });

    expect(result).toBe("slow");
    expect(fast).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledOnce();
    expect(slow).toHaveBeenCalledOnce();

    expect(record.producedBy).toBe("slow");
    expect(record.escalated).toBe(true);
    expect(record.verifyRan).toBe(true);
    expect(record.verifyPassed).toBe(false);
  });

  it("async verify that resolves true keeps the fast result", async () => {
    const router = createDualProcessRouter();
    const fast = vi.fn(async () => "fast" as const);
    const slow = vi.fn(async () => "slow" as const);
    const verify = vi.fn(async () => true);

    const { result, record } = await executeDualProcess(metacogSignal, router, { fast, slow, verify });

    expect(result).toBe("fast");
    expect(record.escalated).toBe(false);
  });

  it("async verify that resolves false escalates to slow", async () => {
    const router = createDualProcessRouter();
    const fast = vi.fn(async () => "fast" as const);
    const slow = vi.fn(async () => "slow" as const);
    const verify = vi.fn(async () => false);

    const { result, record } = await executeDualProcess(metacogSignal, router, { fast, slow, verify });

    expect(result).toBe("slow");
    expect(record.escalated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Executor: decision record completeness
// ---------------------------------------------------------------------------

describe("executeDualProcess — decision record", () => {
  it("record carries the original signal and routing decision", async () => {
    const router = createDualProcessRouter();
    const { record } = await executeDualProcess(routineSignal, router, {
      fast: () => "x" as const,
      slow: () => "y" as const
    });
    expect(record.signal).toBe(routineSignal);
    expect(record.routing.protocol).toBe(OMEGA_DUAL_PROCESS_PROTOCOL);
    expect(record.result).toBe("x");
  });

  it("record result matches the returned result", async () => {
    const router = createDualProcessRouter();
    const { result, record } = await executeDualProcess(routineSignal, router, {
      fast: () => 42 as const,
      slow: () => 99 as const
    });
    expect(result).toBe(record.result);
    expect(record.result).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// Default policy documentation sanity checks
// ---------------------------------------------------------------------------

describe("DEFAULT_DUAL_PROCESS_POLICY — documented defaults", () => {
  it("noveltyThreshold is 0.6", () => {
    expect(DEFAULT_DUAL_PROCESS_POLICY.noveltyThreshold).toBe(0.6);
  });

  it("confidenceThreshold is 0.5", () => {
    expect(DEFAULT_DUAL_PROCESS_POLICY.confidenceThreshold).toBe(0.5);
  });

  it("escalateOnUnknownConfidence is false", () => {
    expect(DEFAULT_DUAL_PROCESS_POLICY.escalateOnUnknownConfidence).toBe(false);
  });

  it("escalateOnHighRisk is true", () => {
    expect(DEFAULT_DUAL_PROCESS_POLICY.escalateOnHighRisk).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// No-op self-check: the module exports the expected symbols
// ---------------------------------------------------------------------------

describe("module surface", () => {
  it("exports OMEGA_DUAL_PROCESS_PROTOCOL as a const string", () => {
    expect(typeof OMEGA_DUAL_PROCESS_PROTOCOL).toBe("string");
  });

  it("exports createDualProcessRouter as a function", () => {
    expect(typeof createDualProcessRouter).toBe("function");
  });

  it("exports executeDualProcess as a function", () => {
    expect(typeof executeDualProcess).toBe("function");
  });

  it("exports DEFAULT_DUAL_PROCESS_POLICY as an object", () => {
    expect(typeof DEFAULT_DUAL_PROCESS_POLICY).toBe("object");
  });
});

// ---------------------------------------------------------------------------
// Stubs wired at top of file — suppress unused-variable lint warnings by
// exercising them in one final check
// ---------------------------------------------------------------------------
describe("top-level stubs (used to verify vi.fn setup)", () => {
  it("fastStub and slowStub are vi.fn instances", () => {
    expect(vi.isMockFunction(fastStub)).toBe(true);
    expect(vi.isMockFunction(slowStub)).toBe(true);
  });
});
