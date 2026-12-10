/**
 * 7D->7B seam - the turn-receipt recorder.
 *
 * The {@link RealtimeTurnCoordinator} COMPUTES turn-taking receipts (endpoint / speculation /
 * backchannel) but writes nothing; the room provider owns the durable, sequenced event log. This
 * recorder is the honest bridge: it takes the coordinator's returned receipts and appends each as
 * its advisory projection event (`turn.endpointed` / `turn.speculation` / `turn.backchannel`) via
 * the provider's additive {@link RealtimeRoomProvider.recordTurnReceipt} method - so the receipts
 * land in the same append-only, kill-survivable log the evals and `/os/realtime` read routes
 * consume. It does NOT side-door the state store: recording goes through the provider (which mints
 * the sequence, persists, and enforces the active-session invariant) exactly like every other event.
 *
 * The interruption receipt keeps its shipped `interrupt()` path (it already emits an `interruption`
 * event); this recorder only writes the three additive kinds that had no provider path.
 *
 * PROVIDER-NEUTRAL. {@link projectTurnCoordinatorReceipt} is the single, shared receipt->event data
 * projection (the exact fields the evals/routes read); the in-memory reference provider and any
 * vendor adapter that implements `recordTurnReceipt` produce the same shape by calling it.
 *
 * @module harness-os/realtime/turn-recorder
 */

import type { JsonObject } from "../../types.js";
import {
  OMEGA_REALTIME_ROOM_BACKCHANNEL_RECEIPT_PROTOCOL,
  OMEGA_REALTIME_ROOM_ENDPOINT_RECEIPT_PROTOCOL,
  OMEGA_REALTIME_ROOM_SPECULATION_RECEIPT_PROTOCOL
} from "./constants.js";
import { RealtimeRoomError } from "./errors.js";
import { jsonData } from "./helpers.js";
import type { RealtimeRoomProvider } from "./provider.js";
import type { RealtimeTurnPhaseOutcome } from "./turn-coordinator.js";
import type {
  RealtimeRoomEvent,
  RealtimeRoomEventKind,
  RealtimeRoomSpeculationReceipt,
  RealtimeTurnCoordinatorReceipt
} from "./types.js";

/**
 * Project a 7D turn-coordinator receipt into its recorded event kind + data payload. This is the
 * authoritative event-shape contract the evals (`evaluateRealtimeRoomSession`) and the
 * `/os/realtime/sessions/:id/receipts` route read. Pure + deterministic.
 */
export function projectTurnCoordinatorReceipt(
  receipt: RealtimeTurnCoordinatorReceipt
): { readonly kind: RealtimeRoomEventKind; readonly data: JsonObject } {
  switch (receipt.protocol) {
    case OMEGA_REALTIME_ROOM_ENDPOINT_RECEIPT_PROTOCOL:
      return {
        kind: "turn.endpointed",
        data: jsonData({
          receiptId: receipt.id,
          turnId: receipt.turnId,
          participantId: receipt.participantId,
          mode: receipt.mode,
          decision: receipt.decision,
          reason: receipt.reason,
          confidence: receipt.confidence,
          evidence: receipt.evidence
        })
      };
    case OMEGA_REALTIME_ROOM_SPECULATION_RECEIPT_PROTOCOL:
      return {
        kind: "turn.speculation",
        data: jsonData({
          receiptId: receipt.id,
          speculationId: receipt.speculationId,
          turnId: receipt.turnId,
          outcome: receipt.outcome,
          reason: receipt.reason,
          effectiveLatencyMs: receipt.effectiveLatencyMs,
          predictedSummary: receipt.predictedSummary
        })
      };
    case OMEGA_REALTIME_ROOM_BACKCHANNEL_RECEIPT_PROTOCOL:
      return {
        kind: "turn.backchannel",
        data: jsonData({
          receiptId: receipt.id,
          turnId: receipt.turnId,
          participantId: receipt.participantId,
          reason: receipt.reason,
          confidence: receipt.confidence
        })
      };
    default: {
      const unreachable: never = receipt;
      throw new RealtimeRoomError("invalid_input", `Unknown turn-coordinator receipt: ${JSON.stringify(unreachable)}.`);
    }
  }
}

/** Records turn-coordinator receipts into a session's durable event log through the provider. */
export interface RealtimeTurnRecorder {
  /**
   * Record the additive receipts carried by a coordinator {@link RealtimeTurnPhaseOutcome} (the
   * endpoint receipt, a suppressed backchannel receipt, and any speculation rollbacks a barge-in
   * produced). The interruption receipt is intentionally NOT recorded here - the caller records it
   * via the provider's shipped `interrupt()`. Returns the emitted events, in record order.
   */
  recordOutcome(sessionId: string, outcome: RealtimeTurnPhaseOutcome): Promise<readonly RealtimeRoomEvent[]>;
  /** Record one speculation receipt (from `resolveSpeculation`) as a `turn.speculation` event. */
  recordSpeculation(sessionId: string, receipt: RealtimeRoomSpeculationReceipt): Promise<RealtimeRoomEvent>;
}

/**
 * Build a recorder over a room provider. Fail-closed: a provider that does not implement the
 * additive `recordTurnReceipt` method cannot record turn receipts (a vendor adapter must implement
 * it to participate), which surfaces as a typed error rather than a silent drop.
 */
export function createRealtimeTurnRecorder(provider: RealtimeRoomProvider): RealtimeTurnRecorder {
  const record = (sessionId: string, receipt: RealtimeTurnCoordinatorReceipt): Promise<RealtimeRoomEvent> => {
    if (provider.recordTurnReceipt === undefined) {
      throw new RealtimeRoomError(
        "invalid_input",
        "Room provider does not implement recordTurnReceipt; 7D turn receipts cannot be recorded."
      );
    }
    return provider.recordTurnReceipt(sessionId, receipt);
  };

  return {
    async recordOutcome(sessionId, outcome): Promise<readonly RealtimeRoomEvent[]> {
      const events: RealtimeRoomEvent[] = [];
      if (outcome.endpointReceipt !== undefined) {
        events.push(await record(sessionId, outcome.endpointReceipt));
      }
      if (outcome.backchannelReceipt !== undefined) {
        events.push(await record(sessionId, outcome.backchannelReceipt));
      }
      for (const speculation of outcome.speculationReceipts ?? []) {
        events.push(await record(sessionId, speculation));
      }
      return events;
    },

    async recordSpeculation(sessionId, receipt): Promise<RealtimeRoomEvent> {
      return record(sessionId, receipt);
    }
  };
}
