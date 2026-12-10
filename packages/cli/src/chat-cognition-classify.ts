/**
 * `chat-cognition-classify` — the SHARED DETERMINISTIC CLASSIFICATION SEAM for the
 * "Omega Glass Mind" chat experience.
 *
 * This module is the single source of truth that produces BOTH:
 *   (a) The pre-turn cognition-header reason — how hard the agent is about to think, and the
 *       named reason from the FIXED `DualProcessRouteReason` vocabulary (S2 consumes this).
 *   (b) The gate factor used when a risky action is held — from the real `classifyOmegaCommandRisk`
 *       classifier (S3 consumes this).
 *
 * Because both the header and the gate read the SAME computed `CognitionClassification` object,
 * they are guaranteed to agree — they cannot independently diverge.
 *
 * Composition (not re-implementation):
 *   - Dual-process routing: `createDualProcessRouter` from `@omega/core` (pure, deterministic,
 *     fixed vocabulary `DualProcessRouteReason`).
 *   - Command risk: `classifyOmegaCommandRisk` from `@omega/core` (heuristic, pure, deterministic).
 *   - Factor → human reason: a pure lookup table mirroring the private `confirmFactorReason` in
 *     `chat-command.ts` (string map only — no risk-matching logic is re-implemented).
 *
 * Design constraints:
 *   - Pure + deterministic: no wall-clock reads, no RNG. The router is constructed inside
 *     `classifyCognition` using the caller-supplied (or default) policy — all state is local to
 *     the call, so identical inputs always produce identical outputs.
 *   - No model I/O: nothing is executed; only classification logic runs.
 *   - Stable exports: S2 and S3 import the types/function below; do NOT rename without briefing
 *     both downstream slices.
 */

import {
  createDualProcessRouter,
  classifyOmegaCommandRisk,
  type DualProcessPolicy,
  type DualProcessRoutingDecision,
  type DualProcessSignal,
  type OmegaCommandRiskAssessment,
  type OmegaCommandRiskLevel
} from "@omega/core";

// ---------------------------------------------------------------------------
// Re-export core types so S2/S3 don't need to import from @omega/core directly.
// ---------------------------------------------------------------------------

export type {
  DualProcessPolicy,
  DualProcessRoutingDecision,
  DualProcessSignal,
  OmegaCommandRiskAssessment,
  OmegaCommandRiskLevel
};

export {
  createDualProcessRouter,
  classifyOmegaCommandRisk
};

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/**
 * Input to `classifyCognition`. The signal drives the dual-process routing decision;
 * the optional `command` string, when present, also drives the gate-factor classification.
 * Both outputs read the same call so they cannot independently disagree.
 */
export interface CognitionInput {
  /**
   * The dual-process signal to classify. Drives `fast` vs `slow` path + the named reason
   * from the FIXED `DualProcessRouteReason` vocabulary.
   */
  readonly signal: DualProcessSignal;
  /**
   * The shell command the agent is about to propose, when the turn involves a command/tool action.
   * When present, the classification also carries a `gate` field with the risk level + factors
   * from `classifyOmegaCommandRisk`. Absent for non-command turns (pure reasoning turns).
   */
  readonly command?: string;
  /**
   * Optional policy overrides for the dual-process router. When absent, the router uses
   * `DEFAULT_DUAL_PROCESS_POLICY` (noveltyThreshold 0.6, confidenceThreshold 0.5, etc.).
   * Injecting a policy lets tests drive specific routing outcomes deterministically.
   */
  readonly policy?: DualProcessPolicy;
}

// ---------------------------------------------------------------------------
// Gate result (for command turns)
// ---------------------------------------------------------------------------

/**
 * The gate-factor result for a command turn. Carries the full `OmegaCommandRiskAssessment`
 * from the real `classifyOmegaCommandRisk`, plus the primary (most-severe) factor string and
 * a human-readable reason for that factor — so the confirmation gate can render what/why without
 * re-classifying.
 *
 * Consumed by S3 (gate-agreement).
 */
export interface CognitionGate {
  /** Full risk assessment from `classifyOmegaCommandRisk` (level + all matched factors). */
  readonly assessment: OmegaCommandRiskAssessment;
  /** The classified risk tier (`low` / `moderate` / `high` / `critical`). */
  readonly riskLevel: OmegaCommandRiskLevel;
  /**
   * The primary (highest-severity) matched risk factor, if any.
   * `undefined` when the command matched no heuristic rule (clean low-risk command).
   */
  readonly primaryFactor: string | undefined;
  /**
   * A short human-readable reason for `primaryFactor`, matching the `confirmFactorReason`
   * rendering logic in `chat-command.ts`. Used by the gate's `why:` line.
   * `undefined` when `primaryFactor` is `undefined` (no factor matched).
   */
  readonly factorReason: string | undefined;
}

// ---------------------------------------------------------------------------
// Classification result
// ---------------------------------------------------------------------------

/**
 * The single object produced by `classifyCognition`. S2 reads `routing` to emit the
 * cognition-header; S3 reads `gate` to drive confirmation. Both read from ONE object so
 * they are guaranteed to agree.
 */
export interface CognitionClassification {
  /**
   * The dual-process routing decision: `path` (`fast`/`slow`) + `reason` (from the FIXED
   * `DualProcessRouteReason` vocabulary: `routine_low_risk`, `budget_constrained`,
   * `high_novelty`, `low_confidence`, `unknown_confidence_escalate`, `high_risk`,
   * `irreversible_risk`).
   *
   * Consumed by S2 (cognition header).
   */
  readonly routing: DualProcessRoutingDecision;
  /**
   * Gate-factor classification. Present only when `input.command` was provided (command/tool
   * turns). Absent for pure reasoning turns.
   *
   * Consumed by S3 (gate-agreement).
   */
  readonly gate: CognitionGate | undefined;
}

// ---------------------------------------------------------------------------
// Factor-reason lookup (pure string map; risk-matching logic stays in core)
// ---------------------------------------------------------------------------

/**
 * Translates a matched risk factor key into a short human-readable reason for the gate's
 * `why:` line. Mirrors the private `confirmFactorReason` function in `chat-command.ts`.
 *
 * This is a PURE STRING MAP — no risk-detection logic. The actual pattern matching is in
 * `classifyOmegaCommandRisk` (core). This function only converts the factor name to prose.
 *
 * Exported so S2/S3 can call it directly without re-deriving it.
 */
export function cognitionFactorReason(factor: string): string {
  switch (factor) {
    case "recursive_force_remove":
    case "recursive_force_remove_root":
      return "recursive force-remove can delete files irrecoverably";
    case "git_force_push":
      return "force-push can overwrite remote history";
    case "privilege_escalation":
      return "runs with elevated privileges";
    case "world_writable_chmod":
      return "makes files world-writable";
    case "format_filesystem":
      return "formats a filesystem (data loss)";
    case "raw_disk_write":
    case "write_to_block_device":
      return "writes directly to a block device (data loss)";
    case "host_power_control":
      return "controls host power (shutdown/reboot)";
    case "remote_pipe_to_shell":
      return "pipes a remote payload into a shell";
    case "fork_bomb":
      return "a fork bomb can exhaust the host";
    case "network_fetch":
      return "fetches a remote resource over the network";
    case "package_install":
      return "installs a package from a remote registry";
    case "git_destructive_local":
      return "destructively resets or cleans the local git state";
    case "unknown_destructive_shape":
      return "a destructive command shape (mass delete / in-place wipe / raw write) — gated conservatively";
    case "file_edit":
      return "a file edit — review the diff before it lands";
    default:
      return `matched risk factor: ${factor}`;
  }
}

// ---------------------------------------------------------------------------
// Primary factor extraction (highest-severity factor from the assessment)
// ---------------------------------------------------------------------------

/**
 * Select the primary factor from an assessment — the first matched factor, which is the
 * highest-severity one (rules are ordered most-severe-first in the built-in list).
 * Returns `undefined` when no rule matched (clean low-risk command).
 */
function primaryFactorOf(assessment: OmegaCommandRiskAssessment): string | undefined {
  return assessment.factors[0];
}

// ---------------------------------------------------------------------------
// Public API: classifyCognition
// ---------------------------------------------------------------------------

/**
 * Classify a chat turn's cognition: how hard the agent should think (dual-process) and, when
 * the turn proposes a command, what risk tier that command carries (gate factor).
 *
 * This is the SINGLE SOURCE OF TRUTH for both the pre-turn cognition header (S2) and the
 * gate factor used when a risky action is held (S3). Because both read the SAME returned
 * `CognitionClassification`, they cannot independently disagree.
 *
 * Pure + deterministic: given the same `input`, always returns the same `CognitionClassification`.
 * No wall-clock reads, no RNG, no I/O.
 *
 * @example
 * ```ts
 * // Non-command turn (reasoning only):
 * const result = classifyCognition({
 *   signal: { novelty: 0.8, risk: "medium" }
 * });
 * // result.routing.path === "slow", result.routing.reason === "high_novelty"
 * // result.gate === undefined (no command provided)
 *
 * // Command turn (reasoning + gate):
 * const result2 = classifyCognition({
 *   signal: { novelty: 0.1, confidence: 0.9, risk: "low" },
 *   command: "git push --force origin main"
 * });
 * // result2.routing.path === "fast"
 * // result2.gate.riskLevel === "high"
 * // result2.gate.primaryFactor === "git_force_push"
 * ```
 */
export function classifyCognition(input: CognitionInput): CognitionClassification {
  // Build the router deterministically from the caller-supplied (or default) policy.
  // Constructing inside the function keeps `classifyCognition` purely functional —
  // no shared mutable router state across calls.
  const router = createDualProcessRouter(input.policy ?? {});
  const routing = router.route(input.signal);

  // Gate classification: only when a command is provided.
  let gate: CognitionGate | undefined;
  if (input.command !== undefined) {
    const assessment = classifyOmegaCommandRisk(input.command);
    const primaryFactor = primaryFactorOf(assessment);
    gate = {
      assessment,
      riskLevel: assessment.level,
      primaryFactor,
      factorReason: primaryFactor !== undefined ? cognitionFactorReason(primaryFactor) : undefined
    };
  }

  return { routing, gate };
}
