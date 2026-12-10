/**
 * 3D residual - realtime session minutes -> agent-process spend.
 *
 * A realtime room session is billable wall-clock: while an AGENT participant is present in
 * the room, its owning agent process is accruing `realtimeMinutes` (the process kernel's
 * budget dimension). This module maps that observed presence onto `processes.recordSpend`
 * at a SINGLE settle site - session close - so pressure + kill-on-exceed run through the one
 * kernel path (mirroring the managed-sandbox exec->spend precedent in managed/drive.ts).
 *
 * SEPARATION. The pure accrual math ({@link computeRealtimeMinutesAccrual}) and the settle
 * ({@link settleRealtimeSessionSpend}) never import the process kernel; they take a narrow
 * {@link RealtimeSpendSink} (a structural subset the real kernel satisfies), so the room
 * layer stays provider-neutral and the accrual is unit-testable with a fake sink.
 *
 * ROUNDING LAW. minutes = observed wall-clock ms / 60000, kept as a FRACTIONAL DECIMAL. No
 * rounding, no minimum, no invented precision: 90s of presence accrues exactly 1.5 minutes.
 *
 * FAIL-OPEN, NEVER HIDDEN. The settle applies the SAME terminal-process guard as the sandbox
 * wiring: if the owning process is already terminal (or unknown) at settle, we do NOT call
 * recordSpend (the kernel would throw `terminal_process`) - instead the minutes are reported
 * as SKIPPED with a reason in the settlement, so accounting is visible, never swallowed. A
 * LIVE process that breaches `maxRealtimeMinutes` breaches through recordSpend as normal.
 *
 * @module harness-os/realtime/spend-accrual
 */

import type {
  CloseRealtimeRoomSessionOptions,
  CreateRealtimeRoomInput,
  DispatchRealtimeRoomAgentJobInput,
  EndRealtimeRoomTurnOptions,
  JoinRealtimeRoomParticipantInput,
  LeaveRealtimeRoomParticipantOptions,
  PublishRealtimeRoomTrackInput,
  RealtimeRoomInterruptInput,
  RealtimeRoomJobSignalOptions,
  RealtimeRoomProvider,
  SendRealtimeRoomDataInput,
  StartRealtimeRoomTurnInput,
  UnpublishRealtimeRoomTrackOptions
} from "./provider.js";
import type { RealtimeRoomSession } from "./types.js";

/** Wall-clock ms per accrued realtime minute. */
export const REALTIME_MINUTE_MS = 60_000;

/** Process statuses that can accept no further spend (a second recordSpend would throw). */
const TERMINAL_PROCESS_STATUSES: ReadonlySet<string> = new Set(["stopped", "failed", "killed"]);

/** One agent participant's observed presence, converted to accrued minutes. */
export interface RealtimeMinutesAccrualEntry {
  readonly processId: string;
  readonly participantId: string;
  readonly sessionId: string;
  /** Observed presence (joinedAt -> leftAt, or joinedAt -> session close for an orphan). */
  readonly wallClockMs: number;
  /** wallClockMs / 60000, a fractional decimal. */
  readonly minutes: number;
  /** True when the participant was still joined at session close (never explicitly left). */
  readonly orphan: boolean;
}

/** Per-participant realtime-minutes accrual for one session. Pure projection of the snapshot. */
export interface RealtimeMinutesAccrual {
  readonly sessionId: string;
  readonly entries: readonly RealtimeMinutesAccrualEntry[];
  readonly totalMinutes: number;
}

/**
 * Compute per-agent-participant realtime minutes from a (closed) session snapshot. Only
 * participants carrying an owning `processRef` accrue; every other participant is a no-op.
 * A participant still joined at close accrues joinedAt -> session.closedAt (crash/orphan path).
 * Pure + deterministic (reads only the snapshot).
 */
export function computeRealtimeMinutesAccrual(session: RealtimeRoomSession): RealtimeMinutesAccrual {
  const sessionId = session.sessionRef.id;
  const entries: RealtimeMinutesAccrualEntry[] = [];
  for (const participant of session.participants) {
    const processId = participant.processRef?.id;
    if (processId === undefined) {
      continue; // no owning process -> nothing to bill (honest no-op)
    }
    const endIso = participant.leftAt ?? session.closedAt;
    if (endIso === undefined) {
      continue; // session not closed and participant still present: nothing observed to settle yet
    }
    const start = Date.parse(participant.joinedAt);
    const end = Date.parse(endIso);
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      continue; // unparseable timestamps: refuse to invent a duration
    }
    const wallClockMs = Math.max(0, end - start);
    entries.push({
      processId,
      participantId: participant.id,
      sessionId,
      wallClockMs,
      minutes: wallClockMs / REALTIME_MINUTE_MS,
      orphan: participant.leftAt === undefined
    });
  }
  const totalMinutes = entries.reduce((sum, entry) => sum + entry.minutes, 0);
  return { sessionId, entries, totalMinutes };
}

// ---------------------------------------------------------------------------
// Settle against the process kernel
// ---------------------------------------------------------------------------

/** The minimal read of a process the settle needs (the real kernel record satisfies this). */
export interface RealtimeSpendProcessView {
  readonly status: string;
}

/** The narrow slice of the process kernel the settle drives. The real kernel is assignable. */
export interface RealtimeSpendSink {
  getProcess(id: string): RealtimeSpendProcessView | undefined;
  recordSpend(id: string, delta: { readonly realtimeMinutes: number }): unknown;
}

/** Why a process's accrued minutes were not applied at settle. */
export type RealtimeSpendSkipReason = "zero_minutes" | "process_not_found" | "process_terminal";

/** One process's settlement outcome. */
export interface RealtimeSpendSettlementEntry {
  readonly processId: string;
  readonly minutes: number;
  readonly applied: boolean;
  /** Present when `applied` is false. */
  readonly skipReason?: RealtimeSpendSkipReason;
  /** The process status observed when skipped as terminal. */
  readonly processStatus?: string;
}

/** The result of settling one session's realtime minutes into agent-process spend. */
export interface RealtimeSpendSettlement {
  readonly sessionId: string;
  readonly entries: readonly RealtimeSpendSettlementEntry[];
  readonly totalMinutesApplied: number;
  /** Minutes that were observed but NOT applied (terminal/unknown process) - surfaced, not hidden. */
  readonly totalMinutesSkipped: number;
}

/**
 * Settle a session's realtime minutes into the owning agent processes. Aggregates minutes per
 * process into ONE `recordSpend` call (so a `maxRealtimeMinutes` breach fires once), guards the
 * terminal-process case (skipped + surfaced, never a swallowed throw), and returns a full
 * per-process settlement.
 */
export function settleRealtimeSessionSpend(
  session: RealtimeRoomSession,
  sink: RealtimeSpendSink
): RealtimeSpendSettlement {
  const accrual = computeRealtimeMinutesAccrual(session);
  const minutesByProcess = new Map<string, number>();
  for (const entry of accrual.entries) {
    minutesByProcess.set(entry.processId, (minutesByProcess.get(entry.processId) ?? 0) + entry.minutes);
  }

  const entries: RealtimeSpendSettlementEntry[] = [];
  let totalMinutesApplied = 0;
  let totalMinutesSkipped = 0;
  for (const [processId, minutes] of minutesByProcess) {
    if (minutes <= 0) {
      entries.push({ processId, minutes, applied: false, skipReason: "zero_minutes" });
      continue;
    }
    const process = sink.getProcess(processId);
    if (process === undefined) {
      entries.push({ processId, minutes, applied: false, skipReason: "process_not_found" });
      totalMinutesSkipped += minutes;
      continue;
    }
    if (TERMINAL_PROCESS_STATUSES.has(process.status)) {
      // Already terminal: recordSpend would throw. Surface the minutes as skipped so a real
      // breach is never HIDDEN; there is no live budget left to breach on a dead process.
      entries.push({ processId, minutes, applied: false, skipReason: "process_terminal", processStatus: process.status });
      totalMinutesSkipped += minutes;
      continue;
    }
    // Live process: accrue. A maxRealtimeMinutes breach fires pressure + kill through the kernel.
    sink.recordSpend(processId, { realtimeMinutes: minutes });
    entries.push({ processId, minutes, applied: true });
    totalMinutesApplied += minutes;
  }
  return { sessionId: accrual.sessionId, entries, totalMinutesApplied, totalMinutesSkipped };
}

// ---------------------------------------------------------------------------
// Provider decorator: settle on every close (clean + crash/orphan)
// ---------------------------------------------------------------------------

/** Options for {@link withRealtimeSpendAccrual}. */
export interface RealtimeSpendAccrualOptions {
  /** Observe each settlement (e.g. for logging/metrics). Never gates the close. */
  readonly onSettle?: (settlement: RealtimeSpendSettlement) => void;
}

/**
 * Wrap a room provider so EVERY `closeSession` (clean, crash, or orphan) settles the session's
 * realtime minutes into the owning agent processes. All other methods delegate unchanged, so
 * the wrapped value is a drop-in `RealtimeRoomProvider`. The inner close runs FIRST (the
 * snapshot's `closedAt` is what bounds an orphan's presence); settle then reads that snapshot.
 */
export function withRealtimeSpendAccrual(
  provider: RealtimeRoomProvider,
  sink: RealtimeSpendSink,
  options: RealtimeSpendAccrualOptions = {}
): RealtimeRoomProvider {
  return {
    protocol: provider.protocol,
    createRoom: (input?: CreateRealtimeRoomInput) => provider.createRoom(input),
    joinParticipant: (sessionId: string, input: JoinRealtimeRoomParticipantInput) => provider.joinParticipant(sessionId, input),
    leaveParticipant: (sessionId: string, participantId: string, opts?: LeaveRealtimeRoomParticipantOptions) => provider.leaveParticipant(sessionId, participantId, opts),
    publishTrack: (sessionId: string, input: PublishRealtimeRoomTrackInput) => provider.publishTrack(sessionId, input),
    unpublishTrack: (sessionId: string, trackId: string, opts?: UnpublishRealtimeRoomTrackOptions) => provider.unpublishTrack(sessionId, trackId, opts),
    sendData: (sessionId: string, input?: SendRealtimeRoomDataInput) => provider.sendData(sessionId, input),
    startTurn: (sessionId: string, input?: StartRealtimeRoomTurnInput) => provider.startTurn(sessionId, input),
    endTurn: (sessionId: string, turnId: string, opts?: EndRealtimeRoomTurnOptions) => provider.endTurn(sessionId, turnId, opts),
    interrupt: (sessionId: string, input?: RealtimeRoomInterruptInput) => provider.interrupt(sessionId, input),
    dispatchAgentJob: (sessionId: string, input?: DispatchRealtimeRoomAgentJobInput) => provider.dispatchAgentJob(sessionId, input),
    acceptAgentJob: (sessionId: string, jobId: string, opts?: RealtimeRoomJobSignalOptions) => provider.acceptAgentJob(sessionId, jobId, opts),
    startAgentJob: (sessionId: string, jobId: string, opts?: RealtimeRoomJobSignalOptions) => provider.startAgentJob(sessionId, jobId, opts),
    drainAgentJob: (sessionId: string, jobId: string, opts?: RealtimeRoomJobSignalOptions) => provider.drainAgentJob(sessionId, jobId, opts),
    completeAgentJob: (sessionId: string, jobId: string, opts?: RealtimeRoomJobSignalOptions) => provider.completeAgentJob(sessionId, jobId, opts),
    crashAgentJob: (sessionId: string, jobId: string, opts?: RealtimeRoomJobSignalOptions) => provider.crashAgentJob(sessionId, jobId, opts),
    redispatchAgentJob: (sessionId: string, jobId: string, input?: DispatchRealtimeRoomAgentJobInput) => provider.redispatchAgentJob(sessionId, jobId, input),
    getSession: (sessionId: string) => provider.getSession(sessionId),
    getJob: (sessionId: string, jobId: string) => provider.getJob(sessionId, jobId),
    events: (sessionId?: string) => provider.events(sessionId),
    close: () => provider.close?.(),
    async closeSession(sessionId: string, opts?: CloseRealtimeRoomSessionOptions) {
      const receipt = await provider.closeSession(sessionId, opts);
      const session = await provider.getSession(sessionId);
      const settlement = settleRealtimeSessionSpend(session, sink);
      options.onSettle?.(settlement);
      return receipt;
    }
  };
}
