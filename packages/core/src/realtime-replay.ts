/**
 * Realtime replay on its own: rebuild a session's turns, signals and interruptions from recorded
 * realtime events, and summarize transport diagnostics, with no runtime dependency.
 */

import { orderRealtimeReplayEvents } from "./realtime-replay-order.js";
import type { JsonObject, JsonValue } from "./types.js";

export type RealtimeReplaySessionStatus = "idle" | "active" | "responding" | "interrupted" | "closed";

export type RealtimeReplayEventKind =
  | "realtime.session.started"
  | "realtime.input.appended"
  | "realtime.input.cleared"
  | "realtime.turn.signal"
  | "realtime.turn.detected"
  | "realtime.transport.stats"
  | "realtime.turn.committed"
  | "realtime.response.started"
  | "realtime.response.model_stream"
  | "realtime.response.delta"
  | "realtime.response.completed"
  | "realtime.response.interrupted"
  | "realtime.response.cancelled"
  | "realtime.response.failed"
  | "realtime.session.closed";

export interface RealtimeReplayEvent {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: RealtimeReplayEventKind;
  readonly timestamp: string;
  readonly data: JsonObject;
}

export interface RealtimeReplayInterruption {
  readonly timestamp: string;
  readonly source?: string;
  readonly reason?: string;
  readonly probability?: number;
  readonly atOffsetMs?: number;
  readonly metadata?: JsonObject;
}

export interface RealtimeReplaySignal {
  readonly timestamp: string;
  readonly kind?: string;
  readonly source?: string;
  readonly mode?: string;
  readonly actions: readonly string[];
  readonly evidence?: JsonObject;
}

export interface RealtimeReplayTurn {
  readonly turnId: string;
  readonly turnIndex: number;
  readonly committedAt: string;
  readonly responseStartedAt?: string;
  readonly responseCompletedAt?: string;
  readonly responseCancelledAt?: string;
  readonly responseFailedAt?: string;
  readonly inputParts: readonly JsonObject[];
  readonly modelStreamEvents: readonly JsonObject[];
  readonly responseDeltas: readonly JsonObject[];
  readonly output?: JsonObject;
  readonly runId?: string;
  readonly traceId?: string;
  readonly interrupted: boolean;
  readonly interruptions: readonly RealtimeReplayInterruption[];
  readonly error?: string;
}

export interface RealtimeReplay {
  readonly sessionId: string;
  readonly status: RealtimeReplaySessionStatus;
  readonly startedAt?: string;
  readonly closedAt?: string;
  readonly turns: readonly RealtimeReplayTurn[];
  readonly signals: readonly RealtimeReplaySignal[];
  readonly timeline: readonly RealtimeReplayEvent[];
}

export interface RealtimeTransportDiagnosticSummary {
  readonly sessionId: string;
  readonly status: RealtimeReplaySessionStatus;
  readonly eventCount: number;
  readonly turnCount: number;
  readonly signalCount: number;
  readonly inputAppendCount: number;
  readonly mediaInputCount: number;
  readonly transcriptInputCount: number;
  readonly interruptedTurnCount: number;
  readonly failedTurnCount: number;
  readonly transportProviders: readonly string[];
  readonly dispatchIds: readonly string[];
  readonly jobIds: readonly string[];
  readonly transportStatsSampleCount: number;
  readonly averageLatencyMs?: number;
  readonly maxPacketLoss?: number;
  readonly topics: readonly string[];
  readonly participants: readonly string[];
  readonly tracks: readonly string[];
  readonly signalActionCounts: Readonly<Record<string, number>>;
  readonly findings: readonly string[];
}

/**
 * Rebuilds a session's turns from its recorded events: each turn's input, model stream, deltas, output
 * and interruptions, the turn signals, the session status and the full timeline.
 *
 * Events are read by instant (a tie, or an unreadable timestamp, keeps the recorded order), a retransmitted
 * event (an id seen before) once, a second commit of a turn is ignored, and an event of a turn recorded
 * before its commit is applied when the commit arrives.
 *
 * @param events - Realtime events, from any number of sessions.
 * @param sessionId - Keep only this session's events. Without it, every event is used and the replay
 * takes the earliest event's session id.
 * @returns The replay.
 */
export function buildRealtimeReplay(
  events: readonly RealtimeReplayEvent[],
  sessionId?: string
): RealtimeReplay {
  const timeline = orderRealtimeReplayEvents(events.filter((event) => !sessionId || event.sessionId === sessionId));
  const replaySessionId = sessionId ?? timeline[0]?.sessionId ?? "unknown";
  const turns = new Map<string, RealtimeReplayTurn>();
  const signals: RealtimeReplaySignal[] = [];
  let startedAt: string | undefined;
  let closedAt: string | undefined;
  let status: RealtimeReplaySessionStatus = "idle";
  // Events of a turn that arrive before its commit (clock skew between recorders), applied once it commits.
  const early = new Map<string, RealtimeReplayEvent[]>();
  const queue: RealtimeReplayEvent[] = [];

  for (const recorded of timeline) {
    queue.push(recorded);
    while (queue.length > 0) {
      const event = queue.shift()!;
      if (event.kind === "realtime.session.started") {
        startedAt = event.timestamp;
        status = "active";
        continue;
      }
      if (event.kind === "realtime.session.closed") {
        closedAt = event.timestamp;
        status = "closed";
        continue;
      }
      if (event.kind === "realtime.turn.signal") {
        signals.push(realtimeReplaySignal(event));
        continue;
      }

      const turnId = stringValue(event.data.turnId);
      if (!turnId) {
        continue;
      }

      if (event.kind === "realtime.turn.committed") {
        if (turns.has(turnId)) {
          // A second commit of a turn (a retransmit) does not reset what the turn has recorded.
          continue;
        }
        queue.unshift(...(early.get(turnId) ?? []));
        early.delete(turnId);
        turns.set(turnId, {
          turnId,
          turnIndex: numberValue(event.data.turnIndex) ?? turns.size + 1,
          committedAt: event.timestamp,
          inputParts: objectArrayValue(event.data.inputParts),
          modelStreamEvents: [],
          responseDeltas: [],
          interrupted: false,
          interruptions: []
        });
        status = "responding";
        continue;
      }

      const current = turns.get(turnId);
      if (!current) {
        early.set(turnId, [...(early.get(turnId) ?? []), event]);
        continue;
      }

      if (event.kind === "realtime.response.started") {
        turns.set(turnId, {
          ...current,
          responseStartedAt: event.timestamp
        });
        status = "responding";
        continue;
      }

      if (event.kind === "realtime.response.model_stream") {
        const modelStreamEvent = objectValue(event.data.modelStreamEvent);
        turns.set(turnId, {
          ...current,
          modelStreamEvents: [
            ...current.modelStreamEvents,
            {
              timestamp: event.timestamp,
              ...(modelStreamEvent !== undefined ? { modelStreamEvent } : {})
            }
          ]
        });
        continue;
      }

      if (event.kind === "realtime.response.delta") {
        const content = objectValue(event.data.content);
        const textDelta = stringValue(event.data.textDelta);
        turns.set(turnId, {
          ...current,
          responseDeltas: [
            ...current.responseDeltas,
            {
              timestamp: event.timestamp,
              ...(content !== undefined ? { content } : {}),
              ...(textDelta !== undefined ? { textDelta } : {})
            }
          ]
        });
        continue;
      }

      if (event.kind === "realtime.response.interrupted") {
        const interruption = realtimeReplayInterruption(event);
        turns.set(turnId, {
          ...current,
          interrupted: true,
          interruptions: [...current.interruptions, interruption]
        });
        status = "interrupted";
        continue;
      }

      if (event.kind === "realtime.response.completed") {
        const runId = stringValue(event.data.runId);
        const traceId = stringValue(event.data.traceId);
        const output = objectValue(event.data.output);
        turns.set(turnId, {
          ...current,
          responseCompletedAt: event.timestamp,
          interrupted: booleanValue(event.data.interrupted) ?? current.interrupted,
          ...(runId !== undefined ? { runId } : {}),
          ...(traceId !== undefined ? { traceId } : {}),
          ...(output !== undefined ? { output } : {})
        });
        status = "active";
        continue;
      }

      if (event.kind === "realtime.response.cancelled") {
        const error = stringValue(event.data.error);
        turns.set(turnId, {
          ...current,
          responseCancelledAt: event.timestamp,
          interrupted: booleanValue(event.data.interrupted) ?? true,
          ...(error !== undefined ? { error } : {})
        });
        status = "active";
        continue;
      }

      if (event.kind === "realtime.response.failed") {
        const error = stringValue(event.data.error);
        turns.set(turnId, {
          ...current,
          responseFailedAt: event.timestamp,
          ...(error !== undefined ? { error } : {})
        });
        status = "active";
      }
    }
  }

  return {
    sessionId: replaySessionId,
    status,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(closedAt !== undefined ? { closedAt } : {}),
    turns: [...turns.values()].sort((a, b) => a.turnIndex - b.turnIndex),
    signals,
    timeline
  };
}

export function summarizeRealtimeTransportDiagnostics(
  events: readonly RealtimeReplayEvent[],
  sessionId?: string
): RealtimeTransportDiagnosticSummary {
  const replay = buildRealtimeReplay(events, sessionId);
  const providers = new Set<string>();
  const dispatchIds = new Set<string>();
  const jobIds = new Set<string>();
  const topics = new Set<string>();
  const participants = new Set<string>();
  const tracks = new Set<string>();
  const signalActionCounts: Record<string, number> = {};
  let inputAppendCount = 0;
  let mediaInputCount = 0;
  let transcriptInputCount = 0;
  let transportStatsSampleCount = 0;
  let latencySampleCount = 0;
  let latencyTotalMs = 0;
  let maxPacketLoss: number | undefined;

  for (const event of replay.timeline) {
    collectTransportRefs(event.data, { providers, topics, participants, tracks });
    const serverRefs = collectRealtimeServerRefs(event.data);
    for (const dispatchId of serverRefs.dispatchIds) {
      dispatchIds.add(dispatchId);
    }
    for (const jobId of serverRefs.jobIds) {
      jobIds.add(jobId);
    }
    transportStatsSampleCount += serverRefs.transportStatsSampleCount;
    latencySampleCount += serverRefs.latencySampleCount;
    latencyTotalMs += serverRefs.latencyTotalMs;
    if (serverRefs.maxPacketLoss !== undefined) {
      maxPacketLoss = Math.max(maxPacketLoss ?? serverRefs.maxPacketLoss, serverRefs.maxPacketLoss);
    }
    if (event.kind === "realtime.input.appended") {
      inputAppendCount += 1;
      const part = objectValue(event.data.part);
      const partType = stringValue(part?.type);
      if (partType === "audio" || partType === "video" || partType === "image" || partType === "file") {
        mediaInputCount += 1;
      }
      const metadata = objectValue(part?.metadata) ?? objectValue(event.data.metadata);
      const signal = objectValue(metadata?.realtimeTurnSignal);
      if (partType === "text" && stringValue(signal?.kind) === "transcript.final") {
        transcriptInputCount += 1;
      }
    }
    if (event.kind === "realtime.turn.signal") {
      for (const action of objectArrayValue(event.data.actions)) {
        const kind = stringValue(action.kind);
        if (kind !== undefined) {
          signalActionCounts[kind] = (signalActionCounts[kind] ?? 0) + 1;
        }
      }
    }
  }

  const failedTurnCount = replay.turns.filter((turn) => turn.responseFailedAt !== undefined).length;
  const interruptedTurnCount = replay.turns.filter((turn) => turn.interrupted).length;
  const findings: string[] = [];
  if (replay.timeline.length === 0) {
    findings.push("No realtime events recorded.");
  }
  if (replay.startedAt === undefined) {
    findings.push("Session start event is missing.");
  }
  if (replay.signals.length > 0 && replay.turns.length === 0) {
    findings.push("Turn signals exist but no turn has been committed.");
  }
  if (failedTurnCount > 0) {
    findings.push(`${failedTurnCount} realtime turn${failedTurnCount === 1 ? "" : "s"} failed.`);
  }
  if (providers.size === 0) {
    findings.push("No transport provider metadata recorded.");
  }

  return {
    sessionId: replay.sessionId,
    status: replay.status,
    eventCount: replay.timeline.length,
    turnCount: replay.turns.length,
    signalCount: replay.signals.length,
    inputAppendCount,
    mediaInputCount,
    transcriptInputCount,
    interruptedTurnCount,
    failedTurnCount,
    transportProviders: [...providers].sort(),
    dispatchIds: [...dispatchIds].sort(),
    jobIds: [...jobIds].sort(),
    transportStatsSampleCount,
    ...(latencySampleCount > 0 ? { averageLatencyMs: Number((latencyTotalMs / latencySampleCount).toFixed(2)) } : {}),
    ...(maxPacketLoss !== undefined ? { maxPacketLoss } : {}),
    topics: [...topics].sort(),
    participants: [...participants].sort(),
    tracks: [...tracks].sort(),
    signalActionCounts,
    findings
  };
}

function collectRealtimeServerRefs(value: JsonValue): {
  readonly dispatchIds: readonly string[];
  readonly jobIds: readonly string[];
  readonly transportStatsSampleCount: number;
  readonly latencySampleCount: number;
  readonly latencyTotalMs: number;
  readonly maxPacketLoss?: number;
} {
  const dispatchIds: string[] = [];
  const jobIds: string[] = [];
  let transportStatsSampleCount = 0;
  let latencySampleCount = 0;
  let latencyTotalMs = 0;
  let maxPacketLoss: number | undefined;

  const collect = (raw: JsonValue | undefined): void => {
    const object = objectValue(raw);
    if (object === undefined) {
      return;
    }
    const dispatch = objectValue(object.dispatch) ?? objectValue(object.metadata)?.dispatch;
    const dispatchId = objectValue(dispatch)?.id;
    if (typeof dispatchId === "string" && dispatchId) {
      dispatchIds.push(dispatchId);
    }

    const job = objectValue(object.job) ?? objectValue(object.metadata)?.job;
    const jobId = objectValue(job)?.id;
    if (typeof jobId === "string" && jobId) {
      jobIds.push(jobId);
    }

    for (const stats of objectArrayValue(object.transportStats)) {
      transportStatsSampleCount += 1;
      const latencyMs = numberValue(stats.latencyMs);
      const packetLoss = numberValue(stats.packetLoss);
      if (latencyMs !== undefined) {
        latencySampleCount += 1;
        latencyTotalMs += latencyMs;
      }
      if (packetLoss !== undefined) {
        maxPacketLoss = Math.max(maxPacketLoss ?? packetLoss, packetLoss);
      }
    }
  };

  collect(value);
  return {
    dispatchIds,
    jobIds,
    transportStatsSampleCount,
    latencySampleCount,
    latencyTotalMs,
    ...(maxPacketLoss !== undefined ? { maxPacketLoss } : {})
  };
}

function realtimeReplaySignal(event: RealtimeReplayEvent): RealtimeReplaySignal {
  const signal = objectValue(event.data.signal);
  const source = stringValue(signal?.source);
  const kind = stringValue(signal?.kind);
  const mode = stringValue(event.data.mode);
  const evidence = objectValue(event.data.evidence);
  return {
    timestamp: event.timestamp,
    actions: objectArrayValue(event.data.actions)
      .map((action) => stringValue(action.kind))
      .filter((action): action is string => action !== undefined),
    ...(kind !== undefined ? { kind } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(evidence !== undefined ? { evidence } : {})
  };
}

function realtimeReplayInterruption(event: RealtimeReplayEvent): RealtimeReplayInterruption {
  const source = stringValue(event.data.source);
  const reason = stringValue(event.data.reason);
  const probability = numberValue(event.data.probability);
  const atOffsetMs = numberValue(event.data.atOffsetMs);
  const metadata = objectValue(event.data.metadata);
  return {
    timestamp: event.timestamp,
    ...(source !== undefined ? { source } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(probability !== undefined ? { probability } : {}),
    ...(atOffsetMs !== undefined ? { atOffsetMs } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function collectTransportRefs(
  value: JsonValue | undefined,
  refs: {
    readonly providers: Set<string>;
    readonly topics: Set<string>;
    readonly participants: Set<string>;
    readonly tracks: Set<string>;
  }
): void {
  if (value === undefined || value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectTransportRefs(item, refs);
    }
    return;
  }

  const provider = stringValue(value.provider);
  const topic = stringValue(value.topic) ?? stringValue(value.adapterTopic);
  const identity = stringValue(value.identity) ?? stringValue(value.participantIdentity);
  const sid = stringValue(value.sid) ?? stringValue(value.participantSid);
  const explicitTrackId = stringValue(value.trackId);
  const fallbackTrackId = stringValue(value.id);
  if (provider !== undefined) {
    refs.providers.add(provider);
  }
  if (topic !== undefined) {
    refs.topics.add(topic);
  }
  if (identity !== undefined) {
    refs.participants.add(identity);
  }
  if (sid !== undefined) {
    refs.participants.add(sid);
  }
  if (explicitTrackId !== undefined && isTransportStatsObject(value)) {
    refs.tracks.add(explicitTrackId);
  } else if (
    fallbackTrackId !== undefined &&
    (value.kind === "audio" || value.kind === "video" || "settings" in value || "constraints" in value)
  ) {
    refs.tracks.add(fallbackTrackId);
  }
  for (const nested of Object.values(value)) {
    collectTransportRefs(nested, refs);
  }
}

function isTransportStatsObject(value: JsonObject): boolean {
  return "latencyMs" in value ||
    "jitterMs" in value ||
    "packetLoss" in value ||
    "bitrateKbps" in value ||
    "audioLevel" in value ||
    "framesPerSecond" in value;
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: JsonValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function objectValue(value: JsonValue | undefined): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function objectArrayValue(value: JsonValue | undefined): JsonObject[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
