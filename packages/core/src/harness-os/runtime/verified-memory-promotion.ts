// Omega Agent Harness OS - reality-VERIFIED memory promotion (Phase 2D.2).
//
// The memory event log is already fail-closed on the WRITE side: a `promote` event cannot be
// appended without a `PromotionDecision` that names the target event and allows promotion
// (see harness-os/memory/event-log.ts). What was MISSING is the first-class runtime verb:
// callers had to hand-assemble verify + decide + append, so nothing guaranteed the decision
// rested on FRESH reality. This module is that verb, mirroring `createVerifiedReleasePromotion`
// exactly: the reality harness executes the caller's check NOW under a contract that ALWAYS
// DEMANDS A QUORUM, the ONE promotion kernel decides over the fresh receipt, every decision
// (promote AND refusal) is ledger-recorded, and only a receipt-backed `promote` reaches the log.
//
// Honesty rules (mirror of verified-promotion.ts):
//   - `durable` tier through this verb rests on fresh direct execution, never a record of one.
//   - There is NO quorum opt-out. Passing a quorum can only reshape the demand, never remove it.
//   - Refusals are durable: the decision is ledger-recorded BEFORE the refusal throw, so a refused
//     memory promotion leaves the same audit trail as a granted one.
//   - Terminal enforcement stays in the event log's own promote validation (subject must name the
//     target, decision must allow promotion): this verb hands the log the SAME ledger-recorded
//     decision - one enforcement seam, no second decision mint.
//   - Fail fast BEFORE reality runs: an unknown / non-content / deleted target is a caller error
//     (typed `HarnessOsError`), and it must not burn an execution or dirty the ledger.

import {
  createGroundTruthContract,
  promotionDecisionAllowsPromotion,
  type GroundTruthOracleKind,
  type GroundTruthQuorumPolicy,
  type GroundTruthReceipt,
  type GroundTruthSubject,
  type GroundTruthTrustTier,
  type PromotionDecision
} from "../../harness-os-contracts.js";
import type { RealityHarnessHandle } from "../../harness-os-reality-harness.js";
import {
  buildMemoryPromotionSubject,
  decidePromotion,
  type PromotionActorKind,
  type PromotionAntiTheaterPolicy
} from "../../harness-os-promotion-kernel.js";
import type { MemoryEvent, MemoryEventLog, MemoryTruthTier } from "../../harness-os-memory-event-log.js";
import { HarnessOsError } from "./types.js";
import type { PromotionLedger } from "./promotion-ledger.js";
import { DEFAULT_VERIFIED_QUORUM } from "./verified-promotion.js";

/**
 * Every oracle kind a memory promotion contract admits. The fresh check runs through the
 * pre-registered command oracle (`execution`); the rest keep the contract open to any
 * refuters / judges the caller registered on the harness - the quorum policy, not this
 * list, is what decides how much agreement a promote needs.
 */
export const MEMORY_ALLOWED_ORACLE_KINDS: readonly GroundTruthOracleKind[] = [
  "execution",
  "benchmark",
  "static_analysis",
  "human_review",
  "simulation",
  "model_judge",
  "external",
  "custom"
];

/** Dependencies injected by `createHarnessOs`. */
export interface VerifiedMemoryPromotionDeps {
  /** The runtime's reality harness (command oracle pre-registered; callers may register more). */
  readonly reality: RealityHarnessHandle;
  /** The runtime's durable promotion ledger (refusals recorded too). */
  readonly ledger: PromotionLedger;
  /** The canonical memory event log this verb resolves targets from and appends promotes to. */
  readonly memory: MemoryEventLog;
  /** Injected ISO clock. */
  readonly nowIso: () => string;
  /** Anti-theater policy knobs forwarded to `decidePromotion`. Strict by default. */
  readonly policy?: PromotionAntiTheaterPolicy;
  /** Decider identity recorded on the decision. */
  readonly decidedBy?: string;
}

/** Per-call input for {@link PromoteMemoryVerified}. */
export interface PromoteMemoryVerifiedInput {
  /** The content event (`observe|claim|lesson|consolidate`) to promote to `durable`. */
  readonly eventId: string;
  /** Who is claiming this memory deserves durable truth (recorded as the decision's producer). */
  readonly producer: { readonly id: string; readonly kind?: PromotionActorKind };
  /**
   * The fresh executable check (argv) the command oracle runs NOW - the reality that grounds the
   * memory. Required: without fresh execution there is nothing "verified" about this path.
   */
  readonly verifyCommand: readonly string[];
  /** Working directory for the fresh check. */
  readonly verifyCwd?: string;
  /**
   * The quorum the governing contract demands. Defaults to {@link DEFAULT_VERIFIED_QUORUM}. There
   * is no opt-out: passing a policy can only reshape the demand, never remove it.
   */
  readonly quorum?: GroundTruthQuorumPolicy;
  /** Trust tier the contract requires. Defaults to `strong` - fresh direct execution can honestly claim it. */
  readonly requiredTrustTier?: GroundTruthTrustTier;
  /** Why this promotion was attempted (recorded on the decision and the promote event's metadata). */
  readonly reason?: string;
}

/** What a granted verified memory promotion returns: the full receipt trail plus the derived tier. */
export interface PromoteMemoryVerifiedResult {
  /** The appended `promote` event (hash-chained, persisted when the log is file-backed). */
  readonly event: MemoryEvent;
  /** The ledger-recorded promotion decision. */
  readonly decision: PromotionDecision;
  /** The fresh quorum receipt the reality harness minted. */
  readonly receipt: GroundTruthReceipt;
  /** The tier the log now derives for the target - `durable` on every successful return. */
  readonly tier: MemoryTruthTier;
}

/** Thrown when the verified path refuses to promote a memory event. `code` is stable. */
export class MemoryPromotionRefusedError extends Error {
  readonly code = "memory_promotion_refused" as const;
  readonly eventId: string;
  readonly decision: PromotionDecision;
  constructor(eventId: string, decision: PromotionDecision) {
    super(`Memory event '${eventId}' was refused verified promotion (decision: ${decision.decision}). ${decision.reason}`);
    this.name = "MemoryPromotionRefusedError";
    this.eventId = eventId;
    this.decision = decision;
  }
}

/** The verified memory promotion entrypoint mounted on `HarnessOs`. */
export type PromoteMemoryVerified = (input: PromoteMemoryVerifiedInput) => Promise<PromoteMemoryVerifiedResult>;

/**
 * Build the verified memory promotion path. Flow: resolve + validate the target content event
 * (fail fast, nothing recorded) → fresh `reality.verify` on the memory subject under a
 * quorum-demanding contract → ONE `decidePromotion` over the fresh receipt, ledger-recorded even
 * when refused → on a receipt-backed `promote`, append the `promote` event to the memory log
 * (its own validation is the terminal seam) and return the derived `durable` tier.
 *
 * @throws {HarnessOsError} `invalid_options` for a malformed input or an unknown / non-content /
 *   deleted target event (checked BEFORE anything executes or is recorded).
 * @throws {MemoryPromotionRefusedError} when the kernel decision is anything but a receipt-backed
 *   `promote` - the refusing decision is attached and already in the ledger.
 */
export function createVerifiedMemoryPromotion(deps: VerifiedMemoryPromotionDeps): PromoteMemoryVerified {
  const decidedBy = deps.decidedBy ?? "omega-harness-os-verified-memory-gate";
  return async function promoteMemoryVerified(input: PromoteMemoryVerifiedInput): Promise<PromoteMemoryVerifiedResult> {
    // --- Fail-fast validation: caller errors must not run reality or touch the ledger. ---
    if (typeof input.eventId !== "string" || input.eventId.trim().length === 0) {
      throw new HarnessOsError("invalid_options", "eventId must be a non-empty string.");
    }
    if (typeof input.producer?.id !== "string" || input.producer.id.trim().length === 0) {
      throw new HarnessOsError("invalid_options", "producer.id must be a non-empty string.");
    }
    const command = input.verifyCommand;
    if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === "string" && part.length > 0)) {
      throw new HarnessOsError("invalid_options", "verifyCommand must be a non-empty array of non-empty strings (argv).");
    }
    const target = deps.memory.getEvent(input.eventId);
    if (target === undefined) {
      throw new HarnessOsError("invalid_options", `Memory event '${input.eventId}' does not exist in this log.`);
    }
    if (deps.memory.effectiveTier(target.id) === undefined) {
      throw new HarnessOsError(
        "invalid_options",
        `Memory event '${target.id}' is a '${target.kind}' event; only content events (observe|claim|lesson|consolidate) can be promoted.`
      );
    }
    if (deps.memory.isDeleted(target.id)) {
      throw new HarnessOsError("invalid_options", `Memory event '${target.id}' was deleted and is immutable.`);
    }

    // --- FRESH verification: the harness runs the memory's check NOW via the quorum path. ---
    const requiredTrustTier = input.requiredTrustTier ?? "strong";
    const contract = createGroundTruthContract({
      subjectKind: "memory",
      requiredTrustTier,
      allowedOracleKinds: MEMORY_ALLOWED_ORACLE_KINDS,
      quorum: input.quorum ?? DEFAULT_VERIFIED_QUORUM
    });
    const realitySubject: GroundTruthSubject = {
      kind: "memory",
      id: target.id,
      ref: target.eventHash,
      memoryScopeRef: target.scope,
      metadata: {
        command: [...command],
        ...(input.verifyCwd !== undefined ? { cwd: input.verifyCwd } : {})
      }
    };
    const receipt = await deps.reality.verify({ subject: realitySubject, contract });

    // --- ONE kernel decision over the fresh quorum receipt; recorded even when refused. ---
    const subject = buildMemoryPromotionSubject({
      id: target.id,
      scope: target.scope.scope,
      writerAgentId: ownField(target.producer, "agentId") ?? target.producer.id, // the event's own tenancy (P-POLL PP-53)
      source: target.producer.source,
      ...(ownField(target.scope, "sessionId") !== undefined ? { sessionId: ownField(target.scope, "sessionId")! } : {}),
      ...(ownField(target.scope, "tenantId") !== undefined ? { tenantId: ownField(target.scope, "tenantId")! } : {}),
      ...(ownField(target.scope, "orgId") !== undefined ? { orgId: ownField(target.scope, "orgId")! } : {}),
      ...(ownField(target.scope, "workspaceId") !== undefined ? { workspaceId: ownField(target.scope, "workspaceId")! } : {}),
      ...(ownField(target.scope, "userId") !== undefined ? { userId: ownField(target.scope, "userId")! } : {}),
      ...(ownField(target.scope, "processId") !== undefined ? { processId: ownField(target.scope, "processId")! } : {}),
      ...(ownField(target.scope, "societyId") !== undefined ? { societyId: ownField(target.scope, "societyId")! } : {}),
      ...(ownField(target.scope, "lineageId") !== undefined ? { lineageId: ownField(target.scope, "lineageId")! } : {}),
      metadata: { eventKind: target.kind, eventRecordedAt: target.recordedAt, eventHash: target.eventHash }
    });
    const decision = deps.ledger.record(
      decidePromotion({
        subject,
        producer: {
          id: input.producer.id,
          ...(input.producer.kind !== undefined ? { kind: input.producer.kind } : {})
        },
        receipts: [receipt],
        contract,
        policy: deps.policy ?? {},
        decidedBy,
        now: deps.nowIso,
        ...(input.reason !== undefined ? { reason: input.reason } : {})
      })
    );

    // --- Refusal path: the decision is already durable in the ledger; surface it typed. ---
    if (!promotionDecisionAllowsPromotion(decision)) {
      throw new MemoryPromotionRefusedError(target.id, decision);
    }

    // --- Promote: hand the log the SAME decision; its own validation is the terminal seam. ---
    const event = deps.memory.append({
      kind: "promote",
      scope: target.scope,
      producer: { id: input.producer.id, source: "runtime" },
      targetEventId: target.id,
      promotionDecision: decision,
      groundTruthReceiptRef: receipt.id,
      ...(input.reason !== undefined ? { metadata: { reason: input.reason } } : {})
    });

    const tier = deps.memory.effectiveTier(target.id);
    if (tier !== "durable") {
      // Unreachable after a successful promote append; fail closed rather than report a success
      // the log does not derive.
      throw new MemoryPromotionRefusedError(target.id, decision);
    }
    return { event, decision, receipt, tier };
  };
}

// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite these files by line number).
import { ownField } from "../../own-fields.js";
