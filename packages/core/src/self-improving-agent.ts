/**
 * `omega-self-improving-agent/v0` — connective tissue that wires a real run's trace signals
 * into the self-modification rail (propose → gate → apply → rollback).
 *
 * This module is ADDITIVE: it composes existing primitives from
 * `omega-agent-self-modification/v0` and does NOT touch the hot turn loop in runtime.ts.
 *
 * Design invariants (mirrors agent-self-modification.ts):
 * - **No I/O**: no network, no random, no store. Deterministic when every timestamp is supplied:
 *   through `selfImproveAgentSpec`, the proposal's `proposedAt` and the gate's `at` are the current
 *   time when `proposedAt` / `gateInput.at` are omitted (fingerprints and decisions never depend on
 *   them). Signal derivation reads no clock.
 * - **Default-OFF**: empty criteria → no proposal → `improvedSpec` is undefined.
 * - **Governed**: a spec change is only produced when the promotion gate returns `promote`.
 * - **Reversible**: the caller receives the `AppliedAgentSpecModification` so they can call
 *   `rollbackAgentSpecModification(applied)` to restore the prior spec verbatim.
 * - **Composition only**: `proposeAgentSpecModification` and `applyAgentSpecModification`
 *   are called as-is; no logic is re-implemented here.
 */
export const OMEGA_SELF_IMPROVING_AGENT_PROTOCOL = "omega-self-improving-agent/v0" as const;

import {
  applyAgentSpecModification,
  proposeAgentSpecModification,
  type AgentSpecModificationCriteria,
  type AgentSpecModificationSignals,
  type AppliedAgentSpecModification,
  type AgentSpecAvailableTool,
  type ApplyAgentSpecModificationInput
} from "./agent-self-modification.js";
import type { AgentSpec, TraceEvent } from "./types.js";

// ---------------------------------------------------------------------------
// Signal derivation — pure aggregation over trace events
// ---------------------------------------------------------------------------

/**
 * Derive {@link AgentSpecModificationSignals} from a trace produced by a run.
 *
 * Aggregation rules (pure, deterministic, no I/O):
 * - `toolFailures`: count `tool.finished` events where `data.ok === false`, keyed by
 *   `data.name` (the tool name). Tools with 0 failures are omitted.
 * - `toolCallsPerTurn`: `tool.started` count ÷ `model.requested` count. Omitted when there
 *   are no `model.requested` events to avoid division by zero.
 * - Latency is not derived here (no wall-clock access); callers may supply it from external
 *   measurements and pass it into `selfImproveAgentSpec` as an override.
 */
export function deriveAgentSpecModificationSignalsFromTrace(
  events: readonly TraceEvent[]
): AgentSpecModificationSignals {
  const toolFailureCounts: Record<string, number> = {};
  let toolStartedCount = 0;
  let modelRequestedCount = 0;

  for (const event of events) {
    if (event.kind === "tool.finished") {
      if (event.data["ok"] === false) {
        const name = event.data["name"];
        if (typeof name === "string" && name.length > 0) {
          toolFailureCounts[name] = (toolFailureCounts[name] ?? 0) + 1;
        }
      }
    } else if (event.kind === "tool.started") {
      toolStartedCount += 1;
    } else if (event.kind === "model.requested") {
      modelRequestedCount += 1;
    }
  }

  // Build signals conditionally to respect exactOptionalPropertyTypes
  const toolFailures: Record<string, number> | undefined =
    Object.keys(toolFailureCounts).length > 0 ? toolFailureCounts : undefined;

  const toolCallsPerTurn: number | undefined =
    modelRequestedCount > 0 ? toolStartedCount / modelRequestedCount : undefined;

  return {
    ...(toolFailures !== undefined ? { toolFailures } : {}),
    ...(toolCallsPerTurn !== undefined ? { toolCallsPerTurn } : {})
  };
}

// ---------------------------------------------------------------------------
// Self-improvement outcome
// ---------------------------------------------------------------------------

/**
 * The result of one governed self-improvement cycle.
 *
 * - `proposal`: always present (even if it contains 0 changes — that is a valid no-op).
 * - `applied`: present only when the proposal had ≥ 1 change AND the gate ran. When
 *   `applied.decision === "promote"`, `improvedSpec` is the new spec. When the gate
 *   rejected, `applied.decision === "reject"` and `improvedSpec` is undefined.
 * - `improvedSpec`: the new promoted spec, or `undefined` when no change was applied.
 *   The caller can call `rollbackAgentSpecModification(applied)` to restore the prior spec.
 */
export interface SelfImprovementOutcome {
  readonly protocol: typeof OMEGA_SELF_IMPROVING_AGENT_PROTOCOL;
  /** The proposal produced from signals × criteria (may have 0 changes). */
  readonly proposal: ReturnType<typeof proposeAgentSpecModification>;
  /**
   * The gate result — present only when the proposal has ≥ 1 change (otherwise the gate is
   * not consulted, because there is nothing to apply). Use `applied.decision` to distinguish
   * promote vs reject. Carry this to call `rollbackAgentSpecModification(applied)`.
   */
  readonly applied?: AppliedAgentSpecModification;
  /**
   * The new spec — set only when `applied.decision === "promote"`. Undefined means the spec
   * was not changed (either no proposal changes, or the gate rejected, or criteria were empty).
   */
  readonly improvedSpec?: AgentSpec;
}

// ---------------------------------------------------------------------------
// Self-improvement entry point — composition (clock read only for an omitted timestamp)
// ---------------------------------------------------------------------------

export interface SelfImproveAgentSpecInput {
  /** The current spec the agent is running under. */
  readonly spec: AgentSpec;
  /** Measured signals (e.g. from {@link deriveAgentSpecModificationSignalsFromTrace}). */
  readonly signals: AgentSpecModificationSignals;
  /** Operator-declared criteria. Empty / absent criteria = default-OFF (no proposal). */
  readonly criteria: AgentSpecModificationCriteria;
  /** Gate inputs: held-out baseline/candidate results, tolerances, timestamp. */
  readonly gateInput: ApplyAgentSpecModificationInput;
  /**
   * Optional ISO timestamp forwarded to `proposeAgentSpecModification`. When omitted the proposal is
   * stamped with the current time; supply it (and `gateInput.at`) for byte-identical output.
   */
  readonly proposedAt?: string;
  /**
   * The tools registered with the app or runtime that runs the spec, forwarded to `proposeAgentSpecModification`.
   * Read only by live fallback selection (`criteria.fallbackSelection: "live"`).
   */
  readonly availableTools?: readonly AgentSpecAvailableTool[];
}

/**
 * Governed self-improvement cycle (no I/O; reads the clock only for an omitted timestamp):
 *
 * 1. Call `proposeAgentSpecModification(spec, signals, criteria)` → proposal.
 * 2. If the proposal has 0 changes → return early (default-OFF; no gate, no spec change).
 * 3. Otherwise call `applyAgentSpecModification(spec, proposal, gateInput)` → applied.
 * 4. If `applied.decision === "promote"` → return `improvedSpec` (the new spec).
 * 5. If `applied.decision === "reject"` → return with `applied` but no `improvedSpec`.
 *
 * Invariants:
 * - Deterministic when `proposedAt` and `gateInput.at` are supplied: identical inputs then produce
 *   identical outputs. When either is omitted, that timestamp is the current time.
 * - Never auto-applies without a `promote` decision from the gate.
 * - Carries `applied` so the caller can call `rollbackAgentSpecModification(applied)`.
 */
export function selfImproveAgentSpec(input: SelfImproveAgentSpecInput): SelfImprovementOutcome {
  const proposal = proposeAgentSpecModification(
    input.spec,
    input.signals,
    input.criteria,
    {
      ...(input.proposedAt !== undefined ? { proposedAt: input.proposedAt } : {}),
      ...(input.availableTools !== undefined ? { availableTools: input.availableTools } : {})
    }
  );

  // Default-OFF: no changes proposed → return immediately with no modification.
  if (proposal.changes.length === 0) {
    return {
      protocol: OMEGA_SELF_IMPROVING_AGENT_PROTOCOL,
      proposal
    };
  }

  // Run through the gate — COMPOSE existing applyAgentSpecModification.
  const applied = applyAgentSpecModification(input.spec, proposal, input.gateInput);

  if (applied.decision === "promote") {
    return {
      protocol: OMEGA_SELF_IMPROVING_AGENT_PROTOCOL,
      proposal,
      applied,
      improvedSpec: applied.spec
    };
  }

  // Gate rejected — no spec change; carry applied for audit/rollback ref.
  return {
    protocol: OMEGA_SELF_IMPROVING_AGENT_PROTOCOL,
    proposal,
    applied
  };
}

import {
  createCandidatePatchEnvelope,
  evaluateCertifiedHoldoutGate,
  rollbackCandidatePatch,
  type CandidatePatchEnvelope,
  type CertifiedHoldoutGate,
  type CertifiedHoldoutGateInput
} from "./certified-self-improvement.js";

/** A change to certify: the parent and candidate texts, how many bytes may differ, and the holdout results of both. */
export interface CertifiedSelfImprovementInput {
  readonly parent: string;
  readonly candidate: string;
  readonly maxChangedBytes: number;
  readonly holdout: CertifiedHoldoutGateInput;
}
/** What a certification decided. `applied` is the text to go on with: the candidate once promoted, else the parent. */
export interface CertifiedSelfImprovementOutcome {
  readonly protocol: typeof import("./certified-self-improvement.js").OMEGA_CERTIFIED_SELF_IMPROVEMENT_PROTOCOL;
  readonly envelope: CandidatePatchEnvelope;
  readonly gate: CertifiedHoldoutGate;
  readonly applied: string;
  readonly rolledBack: boolean;
}
/**
 * Certifies one candidate: puts the change in an envelope, runs the holdout gate on it, and returns the candidate when it is
 * promoted or the parent when it is not. Holdout results that do not name the SHA-256 of these two texts never promote.
 */
export function certifySelfImprovementCandidate(input: CertifiedSelfImprovementInput): CertifiedSelfImprovementOutcome {
  const envelope = createCandidatePatchEnvelope(input.parent, input.candidate, input.maxChangedBytes);
  const evidenceBound = input.holdout.parentSha256 === envelope.parentSha256 && input.holdout.candidateSha256 === envelope.candidateSha256;
  const gate = evaluateCertifiedHoldoutGate({ ...input.holdout, parentSha256: envelope.parentSha256, candidateSha256: envelope.candidateSha256, evidenceBound });
  if (gate.decision === "promote") return { protocol: gate.protocol, envelope, gate, applied: input.candidate, rolledBack: false };
  return { protocol: gate.protocol, envelope, gate, applied: rollbackCandidatePatch(input.candidate, envelope), rolledBack: true };
}
