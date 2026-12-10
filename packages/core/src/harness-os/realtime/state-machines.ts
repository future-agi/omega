/**
 * Legal-transition tables (state-machine source of truth) for room, participant,
 * track, turn, and agent-job lifecycles, plus the job-status -> process-status
 * projection.
 *
 * Internal to the realtime room module: these names are imported directly by the
 * in-memory provider and are intentionally NOT re-exported from the module barrel.
 *
 * @module harness-os/realtime/state-machines
 */

import type { AgentProcessStatus } from "../../harness-os-contracts.js";
import type {
  RealtimeRoomJobStatus,
  RealtimeRoomParticipantStatus,
  RealtimeRoomSessionStatus,
  RealtimeRoomTrackStatus,
  RealtimeRoomTurnStatus,
  RealtimeTurnPhase
} from "./types.js";

export const SESSION_TRANSITIONS: Record<RealtimeRoomSessionStatus, readonly RealtimeRoomSessionStatus[]> = {
  active: ["closing"],
  closing: ["closed"],
  closed: []
};

export const PARTICIPANT_TRANSITIONS: Record<RealtimeRoomParticipantStatus, readonly RealtimeRoomParticipantStatus[]> = {
  joined: ["left"],
  left: []
};

export const TRACK_TRANSITIONS: Record<RealtimeRoomTrackStatus, readonly RealtimeRoomTrackStatus[]> = {
  published: ["unpublished"],
  unpublished: []
};

export const TURN_TRANSITIONS: Record<RealtimeRoomTurnStatus, readonly RealtimeRoomTurnStatus[]> = {
  active: ["ended"],
  ended: []
};

/**
 * Advisory response-phase transitions for the 7D turn coordinator. Distinct from
 * {@link TURN_TRANSITIONS} (the authoritative turn status): this projects endpointing,
 * speculative pre-roll, barge-in, and completion as a legal-only state machine. The
 * coordinator may chain two legal steps per operation (e.g. `rolled_back -> listening`
 * after `speculating -> rolled_back`), each validated against this table.
 */
export const TURN_PHASE_TRANSITIONS: Record<RealtimeTurnPhase, readonly RealtimeTurnPhase[]> = {
  listening: ["endpointed"],
  endpointed: ["speculating", "responding"],
  speculating: ["committed", "rolled_back"],
  committed: ["responding"],
  rolled_back: ["listening"],
  responding: ["interrupted", "completed"],
  interrupted: ["listening"],
  completed: []
};

export const JOB_TRANSITIONS: Record<RealtimeRoomJobStatus, readonly RealtimeRoomJobStatus[]> = {
  dispatched: ["accepted", "drained", "crashed"],
  accepted: ["running", "drained", "crashed"],
  running: ["completed", "drained", "crashed"],
  drained: [],
  crashed: ["redispatched"],
  redispatched: [],
  completed: []
};

export function canTransition<S extends string>(table: Record<S, readonly S[]>, from: S, to: S): boolean {
  return table[from].includes(to);
}

export function jobProcessStatus(status: RealtimeRoomJobStatus): AgentProcessStatus {
  switch (status) {
    case "dispatched":
    case "accepted":
      return "starting";
    case "running":
      return "running";
    case "drained":
    case "completed":
      return "stopped";
    case "crashed":
    case "redispatched":
      return "failed";
    default:
      return "starting";
  }
}
