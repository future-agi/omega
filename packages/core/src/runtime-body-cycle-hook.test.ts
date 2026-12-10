import { describe, it, expect, vi } from "vitest";
import {
  withBodyCycle,
  isHeldTurnOutcome,
  isAdmittedTurnOutcome,
  isWrappedTurnOutcome,
  OMEGA_RUNTIME_BODY_CYCLE_PROTOCOL,
  type BodyCycleSignal,
  type WithBodyCycleConfig
} from "./runtime-body-cycle-hook.js";
import { isBodyCycleReceipt } from "./body-cycle.js";
import type { BodyCycleState, BodyCycleOptions } from "./body-cycle.js";
import type { DualProcessSignal } from "./dual-process.js";
import type { SurvivalEntity } from "./survival-pressure.js";
import type { KnowledgeItem } from "./entropy.js";
import type { CuriosityExperienceSignal } from "./curiosity.js";
import type { EfficacySignals } from "./efficacy.js";
import type { BiasGuardRecord } from "./bias-guard.js";

// ---------------------------------------------------------------------------
// Shared deterministic fixtures (mirror body-cycle.test.ts so behavior matches the real organs)
// ---------------------------------------------------------------------------

const NOW_MS = 1_700_000_000_000;
const NOW_ISO = new Date(NOW_MS).toISOString();

const stubFast = (_signal: DualProcessSignal) => "fast-result" as const;
const stubSlow = (_signal: DualProcessSignal, _fast: string | undefined) => "slow-result" as const;

const healthyEntity: SurvivalEntity = {
  id: "agent-healthy",
  kind: "agent",
  successRate: 0.9,
  costEfficiency: 0.85,
  sampleSize: 20
};

const freshItem: KnowledgeItem = {
  id: "item-fresh",
  lastValidatedAt: NOW_MS - 1_000,
  confidence: 0.95
};

const learnableSignal: CuriosityExperienceSignal = {
  topic: "distributed-consensus",
  confidence: 0.3,
  predictionError: 0.7,
  priorError: 0.9,
  novelty: 0.75,
  knowledgeFraction: 0.4
};

const routineSignal: DualProcessSignal = {
  novelty: 0.1,
  confidence: 0.95,
  risk: "low"
};

const goodProgressEfficacy: EfficacySignals = {
  progressRatio: 0.7,
  priorProgressRatio: 0.4,
  pastSuccesses: [{ label: "similar-task", similarity: 0.85 }],
  topic: "distributed-consensus"
};

/** Clean bias record → no biases → ADMITTED. */
const cleanBiasRecord: BiasGuardRecord = {
  conclusion: "approach is sound",
  confirmingEvidenceCount: 3,
  disconfirmingEvidenceCount: 2
};

/** Biased record (sunk-cost + confirmation) → over threshold → HELD. */
const biasedRecord: BiasGuardRecord = {
  conclusion: "keep going on the same path",
  confirmingEvidenceCount: 10,
  disconfirmingEvidenceCount: 0,
  priorInvestmentSteps: 5,
  noProgressSignalCount: 3
};

function makeState(biasRecord: BiasGuardRecord): BodyCycleState {
  return {
    entities: [healthyEntity],
    knowledgeItems: [freshItem],
    experienceSignals: [learnableSignal],
    thinkSignal: routineSignal,
    efficacySignals: goodProgressEfficacy,
    biasRecord
  };
}

function makeOptions(): BodyCycleOptions<string> {
  return {
    ports: { fast: stubFast, slow: stubSlow },
    entropyOptions: { now: NOW_MS },
    at: NOW_ISO
  };
}

function makeSignal(biasRecord: BiasGuardRecord): BodyCycleSignal<string> {
  return { state: makeState(biasRecord), options: makeOptions() };
}

// A representative runtime-turn function shape: (input) => Promise<result>.
interface TurnArgs {
  readonly prompt: string;
}
interface TurnResult {
  readonly text: string;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runtime-body-cycle hook (omega-runtime-body-cycle/v0)", () => {
  // -------------------------------------------------------------------------
  // Protocol + structure
  // -------------------------------------------------------------------------

  it("exposes the /v0 protocol constant", () => {
    expect(OMEGA_RUNTIME_BODY_CYCLE_PROTOCOL).toBe("omega-runtime-body-cycle/v0");
  });

  // -------------------------------------------------------------------------
  // HARDENING: a HELD verdict BLOCKS the turn — inner turnFn called ZERO times
  // -------------------------------------------------------------------------

  it("HELD verdict blocks the turn fail-closed: inner turnFn is called ZERO times", async () => {
    const inner = vi.fn<[TurnArgs], Promise<TurnResult>>(async (a) => ({ text: `ran: ${a.prompt}` }));

    const wrapped = withBodyCycle(inner, {
      deriveSignal: (_args: TurnArgs) => makeSignal(biasedRecord)
    });

    const outcome = await wrapped({ prompt: "do the risky thing" });

    // The inner turn NEVER ran.
    expect(inner).toHaveBeenCalledTimes(0);

    expect(outcome.admission).toBe("held");
    expect(outcome.gated).toBe(true);
    expect(isHeldTurnOutcome(outcome)).toBe(true);
    if (isHeldTurnOutcome(outcome)) {
      expect(outcome.reason).toContain("HELD");
      expect(isBodyCycleReceipt(outcome.receipt)).toBe(true);
      expect(outcome.receipt.admission).toBe("held");
      // No `result` key leaks onto a held outcome.
      expect((outcome as { result?: unknown }).result).toBeUndefined();
    }
  });

  it("HELD outcome carries the bias-guard flag names in the default reason", async () => {
    const inner = vi.fn<[TurnArgs], Promise<TurnResult>>(async () => ({ text: "nope" }));
    const wrapped = withBodyCycle(inner, {
      deriveSignal: () => makeSignal(biasedRecord)
    });
    const outcome = await wrapped({ prompt: "x" });
    if (isHeldTurnOutcome(outcome)) {
      // biased record fires SUNK_COST + CONFIRMATION flags; the reason names them.
      expect(outcome.reason).toMatch(/SUNK_COST|CONFIRMATION/);
    } else {
      throw new Error("expected held outcome");
    }
  });

  // -------------------------------------------------------------------------
  // HARDENING: an ADMITTED verdict RUNS the turn + attaches the receipt
  // -------------------------------------------------------------------------

  it("ADMITTED verdict runs the inner turn exactly once and attaches the cycle receipt", async () => {
    const inner = vi.fn<[TurnArgs], Promise<TurnResult>>(async (a) => ({ text: `ran: ${a.prompt}` }));

    const wrapped = withBodyCycle(inner, {
      deriveSignal: (_args: TurnArgs) => makeSignal(cleanBiasRecord)
    });

    const outcome = await wrapped({ prompt: "safe task" });

    // Inner turn ran exactly once with the original args.
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledWith({ prompt: "safe task" });

    expect(outcome.admission).toBe("admitted");
    expect(outcome.gated).toBe(true);
    expect(isAdmittedTurnOutcome(outcome)).toBe(true);
    if (isAdmittedTurnOutcome(outcome)) {
      expect(outcome.result).toEqual({ text: "ran: safe task" });
      // The cycle receipt is attached for auditability.
      expect(outcome.receipt).toBeDefined();
      expect(isBodyCycleReceipt(outcome.receipt)).toBe(true);
      expect(outcome.receipt?.admission).toBe("admitted");
    }
  });

  // -------------------------------------------------------------------------
  // HARDENING: no body-cycle inputs adds NO behavior (DEFAULT-OFF per-turn)
  // -------------------------------------------------------------------------

  it("no body-cycle inputs (deriveSignal returns undefined) adds no behavior: pass-through", async () => {
    const innerRaw = async (a: TurnArgs): Promise<TurnResult> => ({ text: `raw: ${a.prompt}` });
    const inner = vi.fn<[TurnArgs], Promise<TurnResult>>(innerRaw);

    const wrapped = withBodyCycle(inner, {
      deriveSignal: (_args: TurnArgs) => undefined // no inputs for this turn
    });

    // What the unwrapped function would have returned.
    const expected = await innerRaw({ prompt: "untouched" });

    const outcome = await wrapped({ prompt: "untouched" });

    // The inner turn still ran exactly once with the same args.
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledWith({ prompt: "untouched" });

    // Pass-through outcome: admitted, NOT gated, no receipt — and the result is verbatim.
    expect(outcome.admission).toBe("admitted");
    expect(outcome.gated).toBe(false);
    if (isAdmittedTurnOutcome(outcome)) {
      expect(outcome.result).toEqual(expected);
      expect(outcome.receipt).toBeUndefined(); // NO cycle ran ⇒ NO receipt added.
    } else {
      throw new Error("expected admitted pass-through");
    }
  });

  it("a never-derived signal never constructs runBodyCycle inputs (no organ runs)", async () => {
    // The deriver is the ONLY place body-cycle inputs are built. When it returns undefined the
    // wrapper must not invent a state: the inner turn runs unchanged and NO body-cycle is constructed
    // (asserted below — deriver called, inner called, and no receipt is attached on the undefined path).
    const inner = vi.fn<[TurnArgs], Promise<TurnResult>>(async () => ({ text: "ok" }));
    const deriveSignal = vi.fn<[TurnArgs], undefined>(() => undefined);
    const wrapped = withBodyCycle(inner, { deriveSignal });

    const a = await wrapped({ prompt: "a" });
    const b = await wrapped({ prompt: "b" });

    expect(deriveSignal).toHaveBeenCalledTimes(2);
    expect(inner).toHaveBeenCalledTimes(2);
    // No body-cycle was constructed on the undefined path: both outcomes are admitted
    // pass-throughs carrying NO receipt (a receipt only exists when a real cycle ran).
    expect(a.admission).toBe("admitted");
    expect(b.admission).toBe("admitted");
    expect(a.receipt).toBeUndefined();
    expect(b.receipt).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // DETERMINISM
  // -------------------------------------------------------------------------

  it("is deterministic: same signal → same admission + same receipt fingerprint", async () => {
    const inner = async (a: TurnArgs): Promise<TurnResult> => ({ text: a.prompt });
    const config: WithBodyCycleConfig<[TurnArgs], string> = {
      deriveSignal: () => makeSignal(cleanBiasRecord)
    };

    const wrapped = withBodyCycle(inner, config);
    const a = await wrapped({ prompt: "p" });
    const b = await wrapped({ prompt: "p" });

    expect(a.admission).toBe(b.admission);
    if (isAdmittedTurnOutcome(a) && isAdmittedTurnOutcome(b)) {
      expect(a.receipt?.fingerprint).toBe(b.receipt?.fingerprint);
    } else {
      throw new Error("expected both admitted");
    }
  });

  it("held determinism: same biased signal → same held fingerprint, inner never runs across calls", async () => {
    const inner = vi.fn<[TurnArgs], Promise<TurnResult>>(async () => ({ text: "x" }));
    const wrapped = withBodyCycle(inner, { deriveSignal: () => makeSignal(biasedRecord) });

    const a = await wrapped({ prompt: "p" });
    const b = await wrapped({ prompt: "p" });

    expect(inner).toHaveBeenCalledTimes(0);
    if (isHeldTurnOutcome(a) && isHeldTurnOutcome(b)) {
      expect(a.receipt.fingerprint).toBe(b.receipt.fingerprint);
    } else {
      throw new Error("expected both held");
    }
  });

  // -------------------------------------------------------------------------
  // COMPOSITION / non-invasiveness
  // -------------------------------------------------------------------------

  it("forwards all turn arguments verbatim to the inner turn on admit", async () => {
    const inner = vi.fn(async (a: string, b: number, c: boolean) => `${a}:${b}:${c}`);
    const wrapped = withBodyCycle(inner, {
      deriveSignal: (_a: string, _b: number, _c: boolean) => makeSignal(cleanBiasRecord)
    });

    const outcome = await wrapped("alpha", 7, true);
    expect(inner).toHaveBeenCalledWith("alpha", 7, true);
    if (isAdmittedTurnOutcome(outcome)) {
      expect(outcome.result).toBe("alpha:7:true");
    } else {
      throw new Error("expected admitted");
    }
  });

  it("respects a custom heldReason builder", async () => {
    const inner = vi.fn<[TurnArgs], Promise<TurnResult>>(async () => ({ text: "x" }));
    const wrapped = withBodyCycle(inner, {
      deriveSignal: () => makeSignal(biasedRecord),
      heldReason: (r) => `custom-hold fp=${r.fingerprint}`
    });
    const outcome = await wrapped({ prompt: "x" });
    if (isHeldTurnOutcome(outcome)) {
      expect(outcome.reason).toBe(`custom-hold fp=${outcome.receipt.fingerprint}`);
    } else {
      throw new Error("expected held");
    }
    expect(inner).toHaveBeenCalledTimes(0);
  });

  it("awaits an async deriveSignal before gating", async () => {
    const inner = vi.fn<[TurnArgs], Promise<TurnResult>>(async () => ({ text: "ran" }));
    const wrapped = withBodyCycle(inner, {
      deriveSignal: async (_args: TurnArgs) => {
        await Promise.resolve();
        return makeSignal(biasedRecord);
      }
    });
    const outcome = await wrapped({ prompt: "x" });
    expect(outcome.admission).toBe("held");
    expect(inner).toHaveBeenCalledTimes(0);
  });

  // -------------------------------------------------------------------------
  // Type guards
  // -------------------------------------------------------------------------

  it("isWrappedTurnOutcome accepts wrapper outcomes and rejects foreign objects", async () => {
    const inner = async (_a: TurnArgs): Promise<TurnResult> => ({ text: "x" });
    const admitted = await withBodyCycle(inner, { deriveSignal: () => makeSignal(cleanBiasRecord) })({
      prompt: "x"
    });
    const held = await withBodyCycle(inner, { deriveSignal: () => makeSignal(biasedRecord) })({
      prompt: "x"
    });

    expect(isWrappedTurnOutcome(admitted)).toBe(true);
    expect(isWrappedTurnOutcome(held)).toBe(true);

    expect(isWrappedTurnOutcome(null)).toBe(false);
    expect(isWrappedTurnOutcome(undefined)).toBe(false);
    expect(isWrappedTurnOutcome([])).toBe(false);
    expect(isWrappedTurnOutcome({ admission: "admitted" })).toBe(false);
    expect(
      isWrappedTurnOutcome({ protocol: "other", admission: "admitted", gated: true })
    ).toBe(false);
  });

  it("isHeldTurnOutcome and isAdmittedTurnOutcome are mutually exclusive", async () => {
    const inner = async (_a: TurnArgs): Promise<TurnResult> => ({ text: "x" });
    const held = await withBodyCycle(inner, { deriveSignal: () => makeSignal(biasedRecord) })({
      prompt: "x"
    });
    expect(isHeldTurnOutcome(held)).toBe(true);
    expect(isAdmittedTurnOutcome(held)).toBe(false);
  });
});
