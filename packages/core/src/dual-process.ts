/**
 * Dual-process thinking component (`omega-dual-process/v0`).
 *
 * Grounded in Kahneman's two-system model (Thinking, Fast and Slow, 2011): the brain conserves
 * energy by defaulting to fast, automatic, heuristic reasoning (System 1) and only escalates to
 * slow, deliberate, resource-intensive reasoning (System 2) when novelty, low confidence, or high
 * stakes demand it.
 *
 * This module provides two composable primitives:
 *
 *   1. `createDualProcessRouter(policy)` — a PURE, DETERMINISTIC router that classifies a signal
 *      as "fast" or "slow" and explains why. Nothing runs; it only advises.
 *
 *   2. `executeDualProcess(signal, ports)` — an EXECUTOR that wires the router to injected fast /
 *      slow / verify port functions and enforces the fast→verify→escalate→slow lifecycle.
 *
 * Design constraints:
 *   - Default-OFF: nothing constructs a router/executor unless the caller wires one in.
 *   - Deterministic: given the same signal and policy, the router always produces the same
 *     routing decision — no randomness, no side effects.
 *   - No model I/O in core: fast, slow, and verify are injected ports (pure function slots).
 *     Tests use deterministic stubs; production wires real model calls outside core.
 *   - Traceable: every execution returns a `DualProcessDecisionRecord` — a structured record
 *     suitable for appending to an agent's trace or audit log.
 */

export const OMEGA_DUAL_PROCESS_PROTOCOL = "omega-dual-process/v0" as const;

// ---------------------------------------------------------------------------
// Signal
// ---------------------------------------------------------------------------

/** Risk / irreversibility level of the action being considered. */
export type DualProcessRiskLevel = "low" | "medium" | "high" | "irreversible";

/**
 * The input signal the router classifies.  All numeric fields are in [0, 1].
 *
 * Default thresholds (see `DEFAULT_DUAL_PROCESS_POLICY`):
 *   - novelty >= 0.6  ⟹ SLOW
 *   - confidence < 0.5 (when provided) ⟹ SLOW
 *   - risk "high" or "irreversible" ⟹ SLOW
 *   - otherwise ⟹ FAST
 */
export interface DualProcessSignal {
  /**
   * How novel / out-of-distribution this situation is (0 = fully routine, 1 = completely novel).
   * High novelty means fast heuristics may not apply.
   */
  readonly novelty: number;
  /**
   * Confidence in the fast / heuristic answer (0 = no confidence, 1 = certain).
   * When absent, confidence is treated as UNKNOWN; the router uses `escalateOnLowConfidence`
   * to decide whether unknown confidence triggers escalation.
   */
  readonly confidence?: number;
  /** Risk / irreversibility of the action. */
  readonly risk: DualProcessRiskLevel;
  /**
   * Whether a quick metacognitive "verify" check is available that can catch fast-path mistakes
   * before committing.  When true, the executor will run `verify` on the fast result and escalate
   * if it fails, even if the router said "fast".
   */
  readonly metacognitiveCheckAvailable?: boolean;
  /**
   * Optional cost budget hint.  A zero or near-zero budget biases toward FAST even when other
   * signals are ambiguous. Not a hard override — the router only uses it when all other signals
   * are below their escalation thresholds.
   */
  readonly costBudget?: number;
}

// ---------------------------------------------------------------------------
// Policy (configurable thresholds)
// ---------------------------------------------------------------------------

/**
 * Configurable routing thresholds.  Absent fields default to `DEFAULT_DUAL_PROCESS_POLICY`.
 *
 * Default thresholds documented:
 *   - noveltyThreshold: 0.6  — route SLOW when novelty >= this value
 *   - confidenceThreshold: 0.5 — route SLOW when confidence < this value (if confidence provided)
 *   - escalateOnUnknownConfidence: false — treat absent confidence as "not low"
 *   - escalateOnHighRisk: true — route SLOW when risk is "high" or "irreversible"
 *   - escalateOnIrreversibleOnly: false — when false, BOTH "high" and "irreversible" escalate
 */
export interface DualProcessPolicy {
  /**
   * The novelty (0 to 1) at or above which a call takes the slow path.
   *
   * @default 0.6
   */
  readonly noveltyThreshold?: number;
  /**
   * The confidence (0 to 1) below which a call takes the slow path. It applies only when the
   * signal carries a confidence.
   *
   * @default 0.5
   */
  readonly confidenceThreshold?: number;
  /**
   * Treats a signal with no confidence as low confidence, so it takes the slow path. When `false`,
   * missing confidence does not send a call to the slow path by itself.
   *
   * @default false
   */
  readonly escalateOnUnknownConfidence?: boolean;
  /**
   * Sends a call whose risk is `"high"` or `"irreversible"` to the slow path. Set it to `false` to
   * send only `"irreversible"` risk there.
   *
   * @default true
   */
  readonly escalateOnHighRisk?: boolean;
}

/** Default thresholds. These are the documented, stable defaults for v0. */
export const DEFAULT_DUAL_PROCESS_POLICY: Required<DualProcessPolicy> = {
  noveltyThreshold: 0.6,
  confidenceThreshold: 0.5,
  escalateOnUnknownConfidence: false,
  escalateOnHighRisk: true
} as const;

// ---------------------------------------------------------------------------
// Routing decision
// ---------------------------------------------------------------------------

export type DualProcessPath = "fast" | "slow";

/** Reason code for why the router chose a particular path. */
export type DualProcessRouteReason =
  | "routine_low_risk" // fast: low novelty, adequate confidence, low/medium risk
  | "budget_constrained" // fast: cost budget near zero drove the decision
  | "high_novelty" // slow: novelty >= threshold
  | "low_confidence" // slow: confidence < threshold
  | "unknown_confidence_escalate" // slow: confidence absent + escalateOnUnknownConfidence=true
  | "high_risk" // slow: risk is "high"
  | "irreversible_risk"; // slow: risk is "irreversible"

export interface DualProcessRoutingDecision {
  readonly protocol: typeof OMEGA_DUAL_PROCESS_PROTOCOL;
  /** Which path the router recommends. */
  readonly path: DualProcessPath;
  /** Primary reason code. */
  readonly reason: DualProcessRouteReason;
  /**
   * Whether the executor should escalate to SLOW even on a fast result if the metacognitive
   * verify check fails.  True when the signal has `metacognitiveCheckAvailable: true` AND the
   * router chose FAST — i.e., verify acts as a safety net for borderline-fast decisions.
   */
  readonly escalateOnLowConfidence: boolean;
  /** The resolved policy that produced this decision (merged defaults + caller overrides). */
  readonly policy: Required<DualProcessPolicy>;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/**
 * Build a pure, deterministic routing function.
 *
 * @example
 * ```ts
 * const router = createDualProcessRouter({ noveltyThreshold: 0.7 });
 * const decision = router.route({ novelty: 0.8, confidence: 0.9, risk: "low" });
 * // decision.path === "slow"  (novelty 0.8 >= 0.7)
 * ```
 */
export function createDualProcessRouter(policyOverrides: DualProcessPolicy = {}): {
  route(signal: DualProcessSignal): DualProcessRoutingDecision;
} {
  const policy: Required<DualProcessPolicy> = {
    ...DEFAULT_DUAL_PROCESS_POLICY,
    ...policyOverrides
  };

  function route(signal: DualProcessSignal): DualProcessRoutingDecision {
    const { novelty, confidence, risk, metacognitiveCheckAvailable, costBudget } = signal;

    // Escalation checks — ordered from strongest signal to weakest.

    // 1. Irreversibility is the strongest signal: always SLOW regardless of other fields.
    if (risk === "irreversible") {
      return decision("slow", "irreversible_risk", false, policy);
    }

    // 2. High novelty: the fast heuristics were trained on routine situations; this is not one.
    if (novelty >= policy.noveltyThreshold) {
      return decision("slow", "high_novelty", false, policy);
    }

    // 3. High risk (when policy says to escalate on high risk).
    if (risk === "high" && policy.escalateOnHighRisk) {
      return decision("slow", "high_risk", false, policy);
    }

    // 4. Confidence — if provided.
    if (confidence !== undefined) {
      if (confidence < policy.confidenceThreshold) {
        return decision("slow", "low_confidence", false, policy);
      }
    } else if (policy.escalateOnUnknownConfidence) {
      // Confidence absent and policy says to treat unknown as low.
      return decision("slow", "unknown_confidence_escalate", false, policy);
    }

    // 5. Budget-constrained fast path: cost budget is near zero and nothing else escalated.
    //    This is a fast-path hint, not an override of escalation conditions above.
    if (costBudget !== undefined && costBudget <= 0) {
      return decision("fast", "budget_constrained", metacognitiveCheckAvailable ?? false, policy);
    }

    // 6. Routine: low novelty, adequate (or absent+OK) confidence, low/medium risk.
    return decision("fast", "routine_low_risk", metacognitiveCheckAvailable ?? false, policy);
  }

  return { route };
}

function decision(
  path: DualProcessPath,
  reason: DualProcessRouteReason,
  escalateOnLowConfidence: boolean,
  policy: Required<DualProcessPolicy>
): DualProcessRoutingDecision {
  return {
    protocol: OMEGA_DUAL_PROCESS_PROTOCOL,
    path,
    reason,
    escalateOnLowConfidence,
    policy
  };
}

// ---------------------------------------------------------------------------
// Execution ports (injected)
// ---------------------------------------------------------------------------

/**
 * A fast-path executor.  Receives the signal and returns a result synchronously or asynchronously.
 * In production this would call a cheap/cached model; in tests it is a deterministic stub.
 */
export type FastExecutor<T> = (signal: DualProcessSignal) => T | Promise<T>;

/**
 * A slow-path executor.  Receives the signal AND the fast result (when escalation happened from
 * the fast path) so it can incorporate any partial work.  Returns a result.
 */
export type SlowExecutor<T> = (signal: DualProcessSignal, fastResult: T | undefined) => T | Promise<T>;

/**
 * An optional metacognitive verify function.  Receives the fast result and returns `true` when
 * the result is acceptable (no escalation needed) or `false` when escalation is required.
 * Conservative: when verify throws or is absent and escalation is pending, behavior is
 * controlled by `escalateOnLowConfidence` on the routing decision.
 */
export type VerifyFn<T> = (fastResult: T) => boolean | Promise<boolean>;

export interface DualProcessPorts<T> {
  readonly fast: FastExecutor<T>;
  readonly slow: SlowExecutor<T>;
  /** Optional metacognitive check.  Only called when the routing decision permits escalation. */
  readonly verify?: VerifyFn<T>;
}

// ---------------------------------------------------------------------------
// Decision record (trace-ready)
// ---------------------------------------------------------------------------

/** Structured record of one dual-process execution.  Suitable for appending to agent traces. */
export interface DualProcessDecisionRecord<T> {
  readonly protocol: typeof OMEGA_DUAL_PROCESS_PROTOCOL;
  /** The signal that was classified. */
  readonly signal: DualProcessSignal;
  /** The routing decision. */
  readonly routing: DualProcessRoutingDecision;
  /** Which path actually produced the final result. */
  readonly producedBy: DualProcessPath;
  /** Whether escalation from fast→slow occurred. */
  readonly escalated: boolean;
  /** Whether the verify check was run. */
  readonly verifyRan: boolean;
  /** The outcome of the verify check, when it ran. */
  readonly verifyPassed: boolean | undefined;
  /** The final result. */
  readonly result: T;
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

/**
 * Run the dual-process lifecycle for a single decision:
 *
 *  1. Route the signal → fast or slow.
 *  2. If fast: run the fast executor.
 *  3. If fast AND `verify` is provided AND `routing.escalateOnLowConfidence` is true:
 *       run verify on the fast result.  If verify fails → escalate to slow.
 *  4. If slow (either routed or escalated): run the slow executor (with the fast result if
 *       escalation happened, so slow can use partial work).
 *  5. Return the result + a full `DualProcessDecisionRecord` for tracing.
 *
 * @example
 * ```ts
 * const router = createDualProcessRouter();
 * const signal: DualProcessSignal = { novelty: 0.2, confidence: 0.9, risk: "low" };
 * const { result, record } = await executeDualProcess(signal, router, {
 *   fast: (_sig) => "fast-answer",
 *   slow: (_sig, _fast) => "slow-answer",
 *   verify: (fastResult) => fastResult !== "bad",
 * });
 * // result === "fast-answer", record.producedBy === "fast", record.escalated === false
 * ```
 */
export async function executeDualProcess<T>(
  signal: DualProcessSignal,
  router: { route(signal: DualProcessSignal): DualProcessRoutingDecision },
  ports: DualProcessPorts<T>
): Promise<{ result: T; record: DualProcessDecisionRecord<T> }> {
  const routing = router.route(signal);

  // ----- Direct slow path (router decided slow before any fast attempt) -----
  if (routing.path === "slow") {
    const result = await ports.slow(signal, undefined);
    const record: DualProcessDecisionRecord<T> = {
      protocol: OMEGA_DUAL_PROCESS_PROTOCOL,
      signal,
      routing,
      producedBy: "slow",
      escalated: false,
      verifyRan: false,
      verifyPassed: undefined,
      result
    };
    return { result, record };
  }

  // ----- Fast path -----
  const fastResult = await ports.fast(signal);

  // Should we run verify and potentially escalate?
  const shouldVerify = routing.escalateOnLowConfidence && ports.verify !== undefined;

  if (!shouldVerify) {
    // Fast path, no verify check needed.
    const record: DualProcessDecisionRecord<T> = {
      protocol: OMEGA_DUAL_PROCESS_PROTOCOL,
      signal,
      routing,
      producedBy: "fast",
      escalated: false,
      verifyRan: false,
      verifyPassed: undefined,
      result: fastResult
    };
    return { result: fastResult, record };
  }

  // Run the metacognitive verify check.
  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
  const verifyPassed = await ports.verify!(fastResult);

  if (verifyPassed) {
    // Verify passed — keep the fast result.
    const record: DualProcessDecisionRecord<T> = {
      protocol: OMEGA_DUAL_PROCESS_PROTOCOL,
      signal,
      routing,
      producedBy: "fast",
      escalated: false,
      verifyRan: true,
      verifyPassed: true,
      result: fastResult
    };
    return { result: fastResult, record };
  }

  // Verify FAILED — escalate to slow path, passing the fast result as context.
  const slowResult = await ports.slow(signal, fastResult);
  const record: DualProcessDecisionRecord<T> = {
    protocol: OMEGA_DUAL_PROCESS_PROTOCOL,
    signal,
    routing,
    producedBy: "slow",
    escalated: true,
    verifyRan: true,
    verifyPassed: false,
    result: slowResult
  };
  return { result: slowResult, record };
}
