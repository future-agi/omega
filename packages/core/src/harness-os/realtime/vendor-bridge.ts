/**
 * 7C - Provider-neutral inbound-signal bridge.
 *
 * A live vendor room server exposes its own room/participant/track/data/turn/job
 * callbacks. Rather than ask each vendor to re-implement {@link RealtimeRoomProvider}
 * from scratch, a vendor adapter normalizes its callbacks into ONE typed
 * {@link VendorRoomSignal} union and feeds them in as a {@link RealtimeVendorRoomBridge}
 * stream; {@link applyVendorRoomSignal} drives the OS room provider so a real room
 * emits OS refs and receipts.
 *
 * Crash/drain are inbound signals the adapter RECORDS, not values it invents: a real
 * server telling the room a job crashed becomes `{ kind: "job.crash" }`, applied via
 * `crashAgentJob`, which the OS then redispatches. Process-per-job isolation, drain,
 * crash-redispatch, and session lifecycle stay exactly as the 7B state machine models
 * them; the bridge only feeds real signals in.
 *
 * PROVIDER-NEUTRAL. No vendor name enters this module. The live vendor adapter is a
 * provider-package packet (deferred); the local-buildable proof is the
 * {@link DeterministicVendorRoomBridge} fake, whose driven session reproduces the exact
 * conformance event log ({@link runVendorBridgeConformance}).
 *
 * @module harness-os/realtime/vendor-bridge
 */

import { OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL } from "./constants.js";
import { RealtimeRoomError } from "./errors.js";
import { InMemoryRealtimeRoomProvider } from "./in-memory-provider.js";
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
import type { RealtimeRoomEvent, RealtimeRoomEventKind } from "./types.js";

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

/** One normalized inbound signal from a vendor room server. Maps 1:1 to a provider method. */
export type VendorRoomSignal =
  | { readonly kind: "room.open"; readonly input?: CreateRealtimeRoomInput }
  | { readonly kind: "participant.join"; readonly input: JoinRealtimeRoomParticipantInput }
  | { readonly kind: "participant.leave"; readonly participantId: string; readonly options?: LeaveRealtimeRoomParticipantOptions }
  | { readonly kind: "track.publish"; readonly input: PublishRealtimeRoomTrackInput }
  | { readonly kind: "track.unpublish"; readonly trackId: string; readonly options?: UnpublishRealtimeRoomTrackOptions }
  | { readonly kind: "data"; readonly input?: SendRealtimeRoomDataInput }
  | { readonly kind: "turn.start"; readonly input?: StartRealtimeRoomTurnInput }
  | { readonly kind: "turn.end"; readonly turnId: string; readonly options?: EndRealtimeRoomTurnOptions }
  | { readonly kind: "barge_in"; readonly input?: RealtimeRoomInterruptInput }
  | { readonly kind: "job.dispatch"; readonly input?: DispatchRealtimeRoomAgentJobInput }
  | { readonly kind: "job.accept" | "job.start" | "job.drain" | "job.complete" | "job.crash"; readonly jobId: string; readonly options?: RealtimeRoomJobSignalOptions }
  | { readonly kind: "job.redispatch"; readonly jobId: string; readonly input?: DispatchRealtimeRoomAgentJobInput }
  | { readonly kind: "room.close"; readonly options?: CloseRealtimeRoomSessionOptions };

/** The typed kind of every {@link VendorRoomSignal}. */
export type VendorRoomSignalKind = VendorRoomSignal["kind"];

/** The port a live vendor adapter implements: a stream of normalized signals. */
export interface RealtimeVendorRoomBridge {
  readonly protocol: typeof OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL;
  /** Produce the next inbound signal, or undefined when the vendor stream ends. */
  next(): Promise<VendorRoomSignal | undefined>;
}

/**
 * Apply one normalized vendor signal to the room provider and return the single
 * emitted {@link RealtimeRoomEvent} (fail-closed: a signal that produced no event
 * throws `corrupt_state`). `room.open` creates the session and ignores the passed
 * `sessionId`; every other signal targets `sessionId`.
 */
export async function applyVendorRoomSignal(
  provider: RealtimeRoomProvider,
  sessionId: string,
  signal: VendorRoomSignal
): Promise<RealtimeRoomEvent> {
  switch (signal.kind) {
    case "room.open": {
      const session = await provider.createRoom(signal.input);
      return lastEvent(provider, session.sessionRef.id, signal.kind);
    }
    case "participant.join":
      await provider.joinParticipant(sessionId, signal.input);
      return lastEvent(provider, sessionId, signal.kind);
    case "participant.leave":
      await provider.leaveParticipant(sessionId, signal.participantId, signal.options);
      return lastEvent(provider, sessionId, signal.kind);
    case "track.publish":
      await provider.publishTrack(sessionId, signal.input);
      return lastEvent(provider, sessionId, signal.kind);
    case "track.unpublish":
      await provider.unpublishTrack(sessionId, signal.trackId, signal.options);
      return lastEvent(provider, sessionId, signal.kind);
    case "data":
      return provider.sendData(sessionId, signal.input);
    case "turn.start":
      await provider.startTurn(sessionId, signal.input);
      return lastEvent(provider, sessionId, signal.kind);
    case "turn.end":
      await provider.endTurn(sessionId, signal.turnId, signal.options);
      return lastEvent(provider, sessionId, signal.kind);
    case "barge_in":
      await provider.interrupt(sessionId, signal.input);
      return lastEvent(provider, sessionId, signal.kind);
    case "job.dispatch":
      await provider.dispatchAgentJob(sessionId, signal.input);
      return lastEvent(provider, sessionId, signal.kind);
    case "job.accept":
      await provider.acceptAgentJob(sessionId, signal.jobId, signal.options);
      return lastEvent(provider, sessionId, signal.kind);
    case "job.start":
      await provider.startAgentJob(sessionId, signal.jobId, signal.options);
      return lastEvent(provider, sessionId, signal.kind);
    case "job.drain":
      await provider.drainAgentJob(sessionId, signal.jobId, signal.options);
      return lastEvent(provider, sessionId, signal.kind);
    case "job.complete":
      await provider.completeAgentJob(sessionId, signal.jobId, signal.options);
      return lastEvent(provider, sessionId, signal.kind);
    case "job.crash":
      await provider.crashAgentJob(sessionId, signal.jobId, signal.options);
      return lastEvent(provider, sessionId, signal.kind);
    case "job.redispatch":
      // A redispatch emits job.dispatched (replacement) then job.redispatched (marker);
      // the marker is the last event and the one this signal returns.
      await provider.redispatchAgentJob(sessionId, signal.jobId, signal.input);
      return lastEvent(provider, sessionId, signal.kind);
    case "room.close":
      await provider.closeSession(sessionId, signal.options);
      return lastEvent(provider, sessionId, signal.kind);
    default: {
      const unreachable: never = signal;
      throw new RealtimeRoomError("invalid_input", `Unknown vendor room signal: ${JSON.stringify(unreachable)}.`);
    }
  }
}

async function lastEvent(
  provider: RealtimeRoomProvider,
  sessionId: string,
  kind: VendorRoomSignalKind
): Promise<RealtimeRoomEvent> {
  const events = await provider.events(sessionId);
  const event = events[events.length - 1];
  if (event === undefined) {
    throw new RealtimeRoomError(
      "corrupt_state",
      `Vendor signal ${kind} produced no event in session ${sessionId}.`,
      { sessionId, kind }
    );
  }
  return event;
}

// ---------------------------------------------------------------------------
// Deterministic scripted-vendor fake (local-buildable proof)
// ---------------------------------------------------------------------------

/** A {@link RealtimeVendorRoomBridge} that replays a fixed, ordered signal script. */
export class DeterministicVendorRoomBridge implements RealtimeVendorRoomBridge {
  readonly protocol = OMEGA_REALTIME_ROOM_PROVIDER_PROTOCOL;
  private index = 0;

  constructor(private readonly script: readonly VendorRoomSignal[]) {}

  async next(): Promise<VendorRoomSignal | undefined> {
    if (this.index >= this.script.length) {
      return undefined;
    }
    const signal = this.script[this.index];
    this.index += 1;
    return signal;
  }
}

/**
 * The exact event-kind log the conformance happy path produces (19 events; a redispatch
 * contributes both a `job.dispatched` and a `job.redispatched`). The deterministic fake
 * reproduces this sequence, proving the vendor-signal mapping matches the OS contract.
 */
export const DETERMINISTIC_VENDOR_BRIDGE_EVENT_KINDS: readonly RealtimeRoomEventKind[] = [
  "room.created",
  "participant.joined",
  "participant.joined",
  "track.published",
  "data.sent",
  "turn.started",
  "interruption",
  "turn.ended",
  "job.dispatched",
  "job.accepted",
  "job.running",
  "job.crashed",
  "job.dispatched",
  "job.redispatched",
  "job.accepted",
  "job.running",
  "job.drained",
  "participant.left",
  "session.closed"
];

/** A wired deterministic fake: the scripted bridge plus the provider it drives. */
export interface DeterministicVendorRoomBridgeSetup {
  readonly bridge: DeterministicVendorRoomBridge;
  readonly provider: InMemoryRealtimeRoomProvider;
  /** The explicit session id the script opens. */
  readonly sessionId: string;
  /** The event kinds the driven session is expected to produce, in order. */
  readonly expectedEventKinds: readonly RealtimeRoomEventKind[];
}

/**
 * Build the canonical deterministic vendor fake. The provider is constructed with a
 * per-prefix counter id factory so the single agent turn's generated id is the stable
 * `rtturn-1`, which the scripted `turn.end` targets (every other entity id is explicit).
 * The returned pieces feed {@link runVendorBridgeConformance}.
 */
export function createDeterministicVendorRoomBridge(
  options: { readonly clock?: () => number } = {}
): DeterministicVendorRoomBridgeSetup {
  const provider = new InMemoryRealtimeRoomProvider({
    clock: options.clock ?? deterministicVendorClock(),
    idFactory: perPrefixCounterIdFactory(),
    provider: "vendor-bridge-fake"
  });
  const sessionId = "vb-session";
  return {
    bridge: new DeterministicVendorRoomBridge(deterministicVendorRoomScript(sessionId)),
    provider,
    sessionId,
    expectedEventKinds: DETERMINISTIC_VENDOR_BRIDGE_EVENT_KINDS
  };
}

/** The scripted signal list a real vendor's callbacks would normalize into. */
function deterministicVendorRoomScript(sessionId: string): readonly VendorRoomSignal[] {
  return [
    { kind: "room.open", input: { sessionId, roomId: "vb-room", roomName: "vendor-bridge-room" } },
    { kind: "participant.join", input: { identity: "caller", participantId: "vb-p1", kind: "human" } },
    { kind: "participant.join", input: { identity: "observer", participantId: "vb-p2", kind: "human" } },
    { kind: "track.publish", input: { participantId: "vb-p1", kind: "audio", trackId: "vb-t1" } },
    { kind: "data", input: { fromParticipantId: "vb-p1", topic: "chat", payloadSummary: "hello", byteLength: 5 } },
    { kind: "turn.start", input: { participantId: "vb-p1" } },
    { kind: "barge_in", input: { participantId: "vb-p2", reason: "barge-in" } },
    { kind: "turn.end", turnId: "rtturn-1" },
    { kind: "job.dispatch", input: { jobId: "vb-j1", agentName: "vendor-agent", reason: "handle-room" } },
    { kind: "job.accept", jobId: "vb-j1" },
    { kind: "job.start", jobId: "vb-j1" },
    { kind: "job.crash", jobId: "vb-j1", options: { reason: "segfault" } },
    { kind: "job.redispatch", jobId: "vb-j1", input: { jobId: "vb-j2", agentName: "vendor-agent" } },
    { kind: "job.accept", jobId: "vb-j2" },
    { kind: "job.start", jobId: "vb-j2" },
    { kind: "job.drain", jobId: "vb-j2", options: { reason: "shutdown" } },
    { kind: "participant.leave", participantId: "vb-p2", options: { reason: "hangup" } },
    { kind: "room.close", options: { reason: "vendor-bridge-complete" } }
  ];
}

// ---------------------------------------------------------------------------
// Bridge conformance driver
// ---------------------------------------------------------------------------

/** Structured result of driving a vendor bridge through a provider. */
export interface VendorBridgeConformanceReport {
  readonly ok: boolean;
  readonly sessionId?: string;
  readonly signalsApplied: number;
  readonly events: readonly RealtimeRoomEvent[];
  readonly eventKinds: readonly RealtimeRoomEventKind[];
  /** First failure message, if any. */
  readonly failure?: string;
}

/** Options for {@link runVendorBridgeConformance}. */
export interface RunVendorBridgeConformanceOptions {
  /** Safety cap on signals drained from the stream. Default 1000. */
  readonly maxSignals?: number;
}

/**
 * Drive a vendor bridge's signal stream through a room provider and return the driven
 * session's event log. The session id is captured from the first emitted event and
 * threaded to every subsequent signal. Fail-closed: a protocol mismatch, an over-long
 * stream, or a signal that throws produces `ok: false` with a diagnostic `failure`.
 */
export async function runVendorBridgeConformance(
  bridge: RealtimeVendorRoomBridge,
  provider: RealtimeRoomProvider,
  options: RunVendorBridgeConformanceOptions = {}
): Promise<VendorBridgeConformanceReport> {
  if (bridge.protocol !== provider.protocol) {
    return {
      ok: false,
      signalsApplied: 0,
      events: [],
      eventKinds: [],
      failure: `bridge protocol ${bridge.protocol} does not match provider protocol ${provider.protocol}`
    };
  }
  const maxSignals = options.maxSignals ?? 1000;
  let sessionId: string | undefined;
  let signalsApplied = 0;
  try {
    for (let signal = await bridge.next(); signal !== undefined; signal = await bridge.next()) {
      if (signalsApplied >= maxSignals) {
        throw new RealtimeRoomError("invalid_input", `Vendor bridge exceeded maxSignals=${maxSignals}.`);
      }
      const event = await applyVendorRoomSignal(provider, sessionId ?? "", signal);
      sessionId = event.sessionId;
      signalsApplied += 1;
    }
  } catch (error) {
    return {
      ok: false,
      ...(sessionId !== undefined ? { sessionId } : {}),
      signalsApplied,
      events: [],
      eventKinds: [],
      failure: error instanceof Error ? error.message : String(error)
    };
  }
  const events = sessionId !== undefined ? await provider.events(sessionId) : [];
  return {
    ok: sessionId !== undefined && events.length > 0,
    ...(sessionId !== undefined ? { sessionId } : {}),
    signalsApplied,
    events,
    eventKinds: events.map((event) => event.kind)
  };
}

// ---------------------------------------------------------------------------
// Deterministic factories (fixture-local; no wall clock, no randomness)
// ---------------------------------------------------------------------------

function perPrefixCounterIdFactory(): (prefix: string) => string {
  const counters = new Map<string, number>();
  return (prefix: string) => {
    const next = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, next);
    return `${prefix}-${next}`;
  };
}

function deterministicVendorClock(): () => number {
  let tick = 0;
  return () => Date.UTC(2026, 0, 1) + ++tick * 1000;
}
