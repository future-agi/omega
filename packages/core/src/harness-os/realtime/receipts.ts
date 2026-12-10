/**
 * Builders for realtime room receipts (currently the barge-in / interruption
 * receipt; the ground-truth close receipt is assembled inline by the provider on
 * session close).
 *
 * @module harness-os/realtime/receipts
 */

import { createId, nowIso } from "../../id.js";
import type { RealtimeTurnDetectionMode } from "../../realtime-turn-signals.js";
import type { JsonObject } from "../../types.js";
import {
  OMEGA_REALTIME_ROOM_BACKCHANNEL_RECEIPT_PROTOCOL,
  OMEGA_REALTIME_ROOM_ENDPOINT_RECEIPT_PROTOCOL,
  OMEGA_REALTIME_ROOM_INTERRUPTION_RECEIPT_PROTOCOL,
  OMEGA_REALTIME_ROOM_SPECULATION_RECEIPT_PROTOCOL
} from "./constants.js";
import { RealtimeRoomError } from "./errors.js";
import { cleanObject, optionalText, requiredText } from "./helpers.js";
import type {
  RealtimeRoomBackchannelReceipt,
  RealtimeRoomEndpointReceipt,
  RealtimeRoomInterruptionReceipt,
  RealtimeRoomSpeculationReceipt
} from "./types.js";

/** Construct an interruption receipt; validates sessionId and atOffsetMs. */
export function createRealtimeRoomInterruptionReceipt(input: {
  readonly id?: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly participantId?: string;
  readonly reason?: string;
  readonly atOffsetMs?: number;
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}): RealtimeRoomInterruptionReceipt {
  if (input.atOffsetMs !== undefined && (!Number.isFinite(input.atOffsetMs) || input.atOffsetMs < 0)) {
    throw new RealtimeRoomError(
      "invalid_input",
      "RealtimeRoomInterruptionReceipt atOffsetMs must be a non-negative finite number."
    );
  }
  return cleanObject({
    protocol: OMEGA_REALTIME_ROOM_INTERRUPTION_RECEIPT_PROTOCOL,
    id: optionalText(input.id) ?? createId("rtint"),
    sessionId: requiredText(input.sessionId, "sessionId"),
    turnId: optionalText(input.turnId),
    participantId: optionalText(input.participantId),
    reason: optionalText(input.reason),
    atOffsetMs: input.atOffsetMs,
    createdAt: optionalText(input.createdAt) ?? nowIso(),
    metadata: input.metadata
  }) as RealtimeRoomInterruptionReceipt;
}

/**
 * Construct a speculation receipt. `effectiveLatencyMs` MAY be negative (the agent was
 * ready before the human's turn ended); it is validated only for finiteness.
 */
export function createRealtimeRoomSpeculationReceipt(input: {
  readonly id?: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly speculationId: string;
  readonly outcome: "committed" | "rolled_back";
  readonly reason?: string;
  readonly predictedSummary?: string;
  readonly effectiveLatencyMs?: number;
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}): RealtimeRoomSpeculationReceipt {
  if (input.effectiveLatencyMs !== undefined && !Number.isFinite(input.effectiveLatencyMs)) {
    throw new RealtimeRoomError(
      "invalid_input",
      "RealtimeRoomSpeculationReceipt effectiveLatencyMs must be a finite number."
    );
  }
  return cleanObject({
    protocol: OMEGA_REALTIME_ROOM_SPECULATION_RECEIPT_PROTOCOL,
    id: optionalText(input.id) ?? createId("rtspec"),
    sessionId: requiredText(input.sessionId, "sessionId"),
    turnId: requiredText(input.turnId, "turnId"),
    speculationId: requiredText(input.speculationId, "speculationId"),
    outcome: input.outcome,
    reason: optionalText(input.reason),
    predictedSummary: optionalText(input.predictedSummary),
    effectiveLatencyMs: input.effectiveLatencyMs,
    createdAt: optionalText(input.createdAt) ?? nowIso(),
    metadata: input.metadata
  }) as RealtimeRoomSpeculationReceipt;
}

/** Construct an endpoint receipt; validates the reason and the [0,1] confidence. */
export function createRealtimeRoomEndpointReceipt(input: {
  readonly id?: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly participantId?: string;
  readonly mode: RealtimeTurnDetectionMode;
  readonly decision: "commit" | "hold";
  readonly reason: string;
  readonly confidence: number;
  readonly evidence?: JsonObject;
  readonly createdAt?: string;
}): RealtimeRoomEndpointReceipt {
  return cleanObject({
    protocol: OMEGA_REALTIME_ROOM_ENDPOINT_RECEIPT_PROTOCOL,
    id: optionalText(input.id) ?? createId("rtend"),
    sessionId: requiredText(input.sessionId, "sessionId"),
    turnId: optionalText(input.turnId),
    participantId: optionalText(input.participantId),
    mode: input.mode,
    decision: input.decision,
    reason: requiredText(input.reason, "reason"),
    confidence: requireConfidence(input.confidence),
    evidence: input.evidence ?? {},
    createdAt: optionalText(input.createdAt) ?? nowIso()
  }) as RealtimeRoomEndpointReceipt;
}

/** Construct a backchannel receipt; validates the [0,1] confidence. */
export function createRealtimeRoomBackchannelReceipt(input: {
  readonly id?: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly participantId?: string;
  readonly reason?: string;
  readonly confidence: number;
  readonly createdAt?: string;
  readonly metadata?: JsonObject;
}): RealtimeRoomBackchannelReceipt {
  return cleanObject({
    protocol: OMEGA_REALTIME_ROOM_BACKCHANNEL_RECEIPT_PROTOCOL,
    id: optionalText(input.id) ?? createId("rtback"),
    sessionId: requiredText(input.sessionId, "sessionId"),
    turnId: optionalText(input.turnId),
    participantId: optionalText(input.participantId),
    reason: optionalText(input.reason),
    confidence: requireConfidence(input.confidence),
    createdAt: optionalText(input.createdAt) ?? nowIso(),
    metadata: input.metadata
  }) as RealtimeRoomBackchannelReceipt;
}

function requireConfidence(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new RealtimeRoomError("invalid_input", "confidence must be a finite number in [0, 1].");
  }
  return value;
}
