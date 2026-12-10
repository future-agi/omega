/**
 * Realtime sessions: stream input to an agent, commit turns, interrupt responses, and record every step
 * as a realtime event.
 *
 * `OmegaRealtimeSession` wraps one agent on a runtime. You append input parts, then commit a turn,
 * which runs the agent on everything appended; a transport feeds turn signals (speech, silence,
 * transcripts) that can commit and interrupt turns on their own. The module also has the data-channel
 * bridge and room adapter that carry these commands over a transport, content-part helpers, browser
 * media capture, and `buildRealtimeReplay`, which rebuilds the turns from the recorded events.
 */

import { createId, nowIso } from "./id.js";
import { OmegaRuntime } from "./runtime.js";
import { createOmegaStreamingTranscriptionSession } from "./speech.js";
import { modelStreamEventToJson } from "./streaming.js";
import type { OmegaSpeechAudioInput, OmegaSpeechProvider, OmegaSpeechTranscribeStreamInput } from "./speech.js";
import type { AgentSpec, ContentPart, JsonObject, JsonValue, ModelStreamEvent, Modality, RunInput, RunOutput } from "./types.js";

const DEFAULT_REALTIME_TRANSPORT_STATS_WINDOW_SIZE = 128;

/**
 * A session's state: `idle` before it starts, `active` between turns, `responding` while a turn runs,
 * `interrupted` after an interrupt, and `closed`.
 */
export type RealtimeSessionStatus = "idle" | "active" | "responding" | "interrupted" | "closed";

/**
 * The kinds of event a realtime session records, from `realtime.session.started` to
 * `realtime.session.closed`.
 */
export type RealtimeEventKind =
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

/** How turns end. See `RealtimeTurnDetectionOptions.mode`. */
export type RealtimeTurnDetectionMode = "manual" | "vad" | "stt" | "realtime_llm" | "custom";
/**
 * How turn endpoints are chosen. Recorded with the session and passed to each turn's run metadata; the
 * built-in turn detector does not read it.
 */
export type RealtimeEndpointingMode = "manual" | "fixed" | "dynamic";
/**
 * How interruptions are detected. Recorded with the session and passed to each turn's run metadata; the
 * built-in turn detector does not read it.
 */
export type RealtimeInterruptionMode = "manual" | "vad" | "adaptive" | "realtime_llm";
/** What input events record: `metadata` (a summary of each part) or `content` (the part itself). */
export type RealtimeRecordingMode = "metadata" | "content";
export type BinaryContentPartType = Extract<Modality, "image" | "audio" | "video" | "file">;
export type BinaryRealtimePartType = BinaryContentPartType;
export type ContentPartInput = string | ContentPart | readonly ContentPart[];
export type RealtimeTransportRuntime = "browser" | "mobile" | "server" | "telephony" | "embedded" | "custom";
export type RealtimeTransportProtocol = "webrtc" | "sip" | "pstn" | "rtp" | "data-channel" | "websocket" | "http" | "custom";

export interface BinaryContentPartOptions {
  readonly data?: string;
  readonly url?: string;
  readonly mimeType?: string;
  readonly metadata?: JsonObject;
}

export interface RealtimeTransportCapabilities {
  readonly audio: boolean;
  readonly video: boolean;
  readonly text: boolean;
  readonly data: boolean;
  readonly duplex: boolean;
  readonly browserClient: boolean;
  readonly serverWorkers: boolean;
  readonly telephony: boolean;
  readonly recording: boolean;
  readonly ingress: boolean;
  readonly egress: boolean;
  readonly handoff: boolean;
  readonly interruptionSignals: boolean;
}

export interface RealtimeTransportDescriptor {
  readonly id: string;
  readonly name: string;
  readonly provider: string;
  readonly runtimes: readonly RealtimeTransportRuntime[];
  readonly protocols: readonly RealtimeTransportProtocol[];
  readonly capabilities: RealtimeTransportCapabilities;
  readonly requiredEnv?: readonly string[];
  readonly metadata?: JsonObject;
}

export interface RealtimeServerDispatchMetadata {
  readonly id?: string;
  readonly dispatcherId?: string;
  readonly queue?: string;
  readonly priority?: string;
  readonly reason?: string;
  readonly scheduledAt?: string;
  readonly startedAt?: string;
  readonly metadata?: JsonObject;
}

export interface RealtimeServerJobMetadata {
  readonly id?: string;
  readonly kind?: string;
  readonly workerId?: string;
  readonly attempt?: number;
  readonly traceId?: string;
  readonly scheduledAt?: string;
  readonly startedAt?: string;
  readonly metadata?: JsonObject;
}

export interface RealtimeTransportStatsSnapshot {
  readonly id?: string;
  readonly provider?: string;
  readonly participantId?: string;
  readonly participantIdentity?: string;
  readonly trackId?: string;
  readonly timestamp?: string;
  readonly timestampMs?: number;
  readonly latencyMs?: number;
  readonly jitterMs?: number;
  readonly packetLoss?: number;
  readonly bitrateKbps?: number;
  readonly audioLevel?: number;
  readonly framesPerSecond?: number;
  readonly metadata?: JsonObject;
}

export interface RealtimeTransportStatsRecordOptions {
  readonly source?: string;
  readonly metadata?: JsonObject;
}

/** How a session decides that the user has finished a turn. Used by `evaluateRealtimeTurnSignal`. */
export interface RealtimeTurnDetectionOptions {
  /**
   * How turns end. In every mode a `manual.commit` signal commits, and so does a final transcript when
   * `commitOnFinalTranscript` is set. Beyond that:
   * - `manual`: nothing else; you commit.
   * - `vad` and `custom`: at least `minSpeechMs` of speech followed by `minSilenceMs` of silence
   *   commits, and so does a turn older than `maxTurnMs`.
   * - `stt`: a final transcript commits, and so does a turn older than `maxTurnMs`.
   * - `realtime_llm`: a final transcript commits. A session refuses to start in this mode when
   *   interruption is disabled.
   */
  readonly mode: RealtimeTurnDetectionMode;
  /**
   * The turn-detection provider's name. Recorded with the session and passed to each turn's run
   * metadata; the built-in turn detector does not read it.
   */
  readonly provider?: string;
  /**
   * The turn-detection model's name. Recorded with the session and passed to each turn's run metadata;
   * the built-in turn detector does not read it.
   */
  readonly model?: string;
  /**
   * Speech, in milliseconds, that must come before silence can end a turn (`vad` and `custom` modes).
   *
   * @default 160
   */
  readonly minSpeechMs?: number;
  /**
   * Silence after speech, in milliseconds, that ends a turn (`vad` and `custom` modes).
   *
   * @default 480
   */
  readonly minSilenceMs?: number;
  /**
   * A turn older than this, in milliseconds from the first speech, is committed (`vad`, `custom` and
   * `stt` modes). 0 turns the limit off.
   *
   * @default 30000
   */
  readonly maxTurnMs?: number;
  /**
   * An `audio_level` signal at or above this probability counts as speech.
   *
   * @default 0.55
   */
  readonly speechProbabilityThreshold?: number;
  /**
   * An `audio_level` signal at or below this probability counts as silence.
   *
   * @default 0.25
   */
  readonly silenceProbabilityThreshold?: number;
  /**
   * While a response is running, a speech, `audio_level` or `interruption` signal at or above this
   * probability interrupts it. Defaults to the larger of 0.72 and `speechProbabilityThreshold`.
   */
  readonly interruptProbabilityThreshold?: number;
  /**
   * Commit on a final transcript in `manual`, `vad` and `custom` modes too (`stt` and `realtime_llm`
   * always do).
   *
   * @default false
   */
  readonly commitOnFinalTranscript?: boolean;
  /**
   * Append the text of a final transcript signal to the pending input.
   *
   * @default true
   */
  readonly appendTranscript?: boolean;
  /** Free-form JSON recorded with the session. */
  readonly metadata?: JsonObject;
}

/**
 * Endpointing settings. Recorded with the session and passed to each turn's run metadata; the built-in
 * turn detector does not read it.
 */
export interface RealtimeEndpointingOptions {
  /** Endpointing mode. */
  readonly mode: RealtimeEndpointingMode;
  /** Shortest endpointing delay, in milliseconds. */
  readonly minDelayMs?: number;
  /** Longest endpointing delay, in milliseconds. */
  readonly maxDelayMs?: number;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/**
 * Whether speech during a response interrupts it. Only `enabled` changes behaviour; the other fields
 * are recorded with the session.
 */
export interface RealtimeInterruptionOptions {
  /**
   * Let turn signals interrupt a running response.
   *
   * @default true
   */
  readonly enabled?: boolean;
  /**
   * Interruption mode. Recorded with the session and passed to each turn's run metadata; the built-in
   * turn detector does not read it.
   */
  readonly mode?: RealtimeInterruptionMode;
  /**
   * Shortest speech that counts as an interruption. Recorded with the session and passed to each turn's
   * run metadata; the built-in turn detector does not read it.
   */
  readonly minDurationMs?: number;
  /**
   * Resume after a false interruption. Recorded with the session and passed to each turn's run
   * metadata; the built-in turn detector does not read it.
   */
  readonly resumeFalseInterruption?: boolean;
  /**
   * Drop input that arrives while a response cannot be interrupted. Recorded with the session and
   * passed to each turn's run metadata; the built-in turn detector does not read it.
   */
  readonly discardInputIfUninterruptible?: boolean;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/**
 * Start generating before the turn is committed. Recorded with the session and passed to each turn's
 * run metadata; the built-in turn detector does not read it.
 */
export interface RealtimePreemptiveGenerationOptions {
  /** Whether preemptive generation is requested. */
  readonly enabled: boolean;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/**
 * How a realtime session detects turns and interruptions. The default is manual turn detection with
 * interruption enabled.
 */
export interface RealtimeTurnHandlingOptions {
  /** Turn detection settings. Defaults to `manual` mode. */
  readonly turnDetection?: RealtimeTurnDetectionOptions;
  /** Endpointing settings, recorded only. */
  readonly endpointing?: RealtimeEndpointingOptions;
  /** Interruption settings. */
  readonly interruption?: RealtimeInterruptionOptions;
  /** Preemptive generation settings, recorded only. */
  readonly preemptiveGeneration?: RealtimePreemptiveGenerationOptions;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/**
 * What a turn signal reports: `speech`, `silence`, an `audio_level`, a partial or final transcript, a
 * `manual.commit`, an `interruption`, or something `custom`.
 */
export type RealtimeTurnSignalKind =
  | "speech"
  | "silence"
  | "audio_level"
  | "transcript.partial"
  | "transcript.final"
  | "manual.commit"
  | "interruption"
  | "custom";

/**
 * What the turn detector decided to do: append the transcript to the input, commit the turn, or
 * interrupt the running response.
 */
export type RealtimeTurnSignalActionKind =
  | "append_transcript"
  | "commit_turn"
  | "interrupt_response";

/** One observation from the transport or a speech model, fed to the turn detector. */
export interface RealtimeTurnSignal {
  /** What the signal reports. */
  readonly kind: RealtimeTurnSignalKind;
  /**
   * When it happened, in milliseconds on any monotonic clock. In a session, defaults to the previous
   * signal's time plus 1.
   */
  readonly timestampMs?: number;
  /** Where it came from, such as a VAD or a speech-to-text model. */
  readonly source?: string;
  /** Speech probability from 0 to 1. Used before `audioLevel` when both are set. */
  readonly probability?: number;
  /** Audio level from 0 to 1, used as the probability when `probability` is absent. */
  readonly audioLevel?: number;
  /** Transcript text, for transcript signals. */
  readonly text?: string;
  /** Whether the transcript is final. */
  readonly final?: boolean;
  /** How long the observed segment lasted. */
  readonly durationMs?: number;
  /** Free-form JSON. */
  readonly metadata?: JsonObject;
}

/** What the turn detector remembers between signals. */
export interface RealtimeTurnSignalDetectorState {
  /** Signals seen so far. */
  readonly signalCount: number;
  /** When the current stretch of speech began. */
  readonly speechStartedAtMs?: number;
  /** When speech was last heard. */
  readonly lastSpeechAtMs?: number;
  /** When the silence after the last speech began. */
  readonly silenceStartedAtMs?: number;
  /** When the last signal arrived. */
  readonly lastSignalAtMs?: number;
  /** When a turn was last committed. */
  readonly lastCommitAtMs?: number;
}

/** One thing the turn detector decided to do. */
export interface RealtimeTurnSignalAction {
  /** The action. */
  readonly kind: RealtimeTurnSignalActionKind;
  /** Why, such as `speech_then_silence` or `final_transcript`. */
  readonly reason: string;
  /** Confidence from 0 to 1. */
  readonly confidence: number;
  /** The measurements behind the decision. */
  readonly metadata?: JsonObject;
}

/** The session state the turn detector evaluates a signal against. */
export interface RealtimeTurnSignalContext {
  /** The session status. `responding` counts as an active response. */
  readonly status?: RealtimeSessionStatus;
  /** Input parts waiting to be committed. With none, nothing commits. */
  readonly pendingInputCount?: number;
  /** Whether a response is running. While one runs, turns do not commit but may be interrupted. */
  readonly activeResponse?: boolean;
  /** The session's turn handling options. */
  readonly turnHandling?: RealtimeTurnHandlingOptions;
  /** The detector state after the previous signal. */
  readonly state?: RealtimeTurnSignalDetectorState;
}

/** The result of evaluating one turn signal. */
export interface RealtimeTurnSignalEvaluation {
  /** The signal evaluated. */
  readonly signal: RealtimeTurnSignal;
  /** The turn detection mode used. */
  readonly mode: RealtimeTurnDetectionMode;
  /** The detector state before the signal. */
  readonly previousState: RealtimeTurnSignalDetectorState;
  /** The detector state after the signal. Pass it back as `context.state` next time. */
  readonly state: RealtimeTurnSignalDetectorState;
  /** What to do, in order: interrupt, append the transcript, then commit. */
  readonly actions: readonly RealtimeTurnSignalAction[];
  /** The measurements and thresholds behind the decision. */
  readonly evidence: JsonObject;
}

/** One recorded step of a realtime session. */
export interface RealtimeEvent {
  /** Event id, prefixed `rt_evt`. */
  readonly id: string;
  /** The session. */
  readonly sessionId: string;
  /** What happened. */
  readonly kind: RealtimeEventKind;
  /** ISO-8601 time. */
  readonly timestamp: string;
  /** Event details, such as the turn id or the input part. */
  readonly data: JsonObject;
}

/** Receives a realtime session's events. */
export interface RealtimeEventSink {
  /** Records one event. The session awaits it before going on. */
  record(event: RealtimeEvent): Promise<void> | void;
}

/** A realtime event sink that can list events back. */
export interface RealtimeEventStore extends RealtimeEventSink {
  /** Returns the events of one session, or every event when `sessionId` is omitted or empty. */
  list(sessionId?: string): Promise<RealtimeEvent[]>;
}

/** A realtime event store that keeps every event in memory. It is the session's default sink. */
export class InMemoryRealtimeEventSink implements RealtimeEventStore {
  /** Every recorded event, in order. */
  readonly events: RealtimeEvent[] = [];

  /** Appends the event. */
  record(event: RealtimeEvent): void {
    this.events.push(event);
  }

  /** Returns the events of one session, or every event when `sessionId` is omitted or empty. */
  async list(sessionId?: string): Promise<RealtimeEvent[]> {
    return this.events.filter((event) => !sessionId || event.sessionId === sessionId);
  }
}

/** Input to append: a string (a text part), one content part, or several. */
export type RealtimeInput = string | ContentPart | readonly ContentPart[];

export type RealtimeDataChannelCommandKind =
  | "realtime.session.start"
  | "realtime.input.append"
  | "realtime.input.clear"
  | "realtime.turn.signal"
  | "realtime.transport.stats"
  | "realtime.turn.commit"
  | "realtime.response.interrupt"
  | "realtime.replay.get"
  | "realtime.session.close";

export type RealtimeDataChannelOutgoingKind =
  | "realtime.command.ack"
  | "realtime.command.error"
  | "realtime.event"
  | "realtime.turn.result"
  | "realtime.replay.result";

export interface RealtimeDataChannelCommand {
  readonly id?: string;
  readonly kind: RealtimeDataChannelCommandKind;
  readonly input?: RealtimeInput | JsonValue;
  readonly content?: RealtimeInput | JsonValue;
  readonly part?: RealtimeInput | JsonValue;
  readonly parts?: readonly ContentPart[] | JsonValue;
  readonly signal?: JsonValue;
  readonly signalKind?: RealtimeTurnSignalKind;
  readonly timestampMs?: number;
  readonly audioLevel?: number;
  readonly text?: string;
  readonly final?: boolean;
  readonly durationMs?: number;
  readonly source?: string;
  readonly reason?: string;
  readonly stats?: JsonValue;
  readonly transportStats?: JsonValue;
  readonly probability?: number;
  readonly atOffsetMs?: number;
  readonly metadata?: JsonObject;
}

export interface RealtimeDataChannelOutgoingMessage {
  readonly id: string;
  readonly kind: RealtimeDataChannelOutgoingKind;
  readonly sessionId: string;
  readonly timestamp: string;
  readonly requestId?: string;
  readonly channelId?: string;
  readonly event?: RealtimeEvent;
  readonly result?: JsonObject;
  readonly error?: JsonObject;
  readonly metadata?: JsonObject;
}

export type RealtimeDataChannelSend = (message: RealtimeDataChannelOutgoingMessage) => Promise<void> | void;

export interface RealtimeDataChannelBridgeOptions extends Omit<OmegaRealtimeSessionOptions, "eventSink"> {
  readonly channelId?: string;
  readonly eventStore?: RealtimeEventStore;
  readonly send?: RealtimeDataChannelSend;
  readonly onInterrupt?: RealtimeInterruptPropagationHandler;
  /**
   * Tool results to put on each `realtime.turn.result` under `result.output.toolResults`.
   * `"summary"` sends `{ id, name, ok, error? }` per call; `"full"` also sends each result's `content`; `"none"` sends none.
   * The room adapter defaults to `"none"` when `allowAnyParticipant` opens the room and no `destinationIdentities` are set. Everyone who receives the channel's messages sees these (error text is screened for credentials), so use `"none"` where you do not control the audience.
   * @default "summary"
   */
  readonly turnResultToolResults?: RealtimeTurnResultToolResults;
}

/** How much of a turn's tool results `realtime.turn.result` carries. */
export type RealtimeTurnResultToolResults = "none" | "summary" | "full";

/**
 * Decides whether a room participant may drive the session. Return `false` to drop the data.
 * Called after `allowedParticipantIdentities`, only for data on the adapter's topic.
 */
export type RealtimeRoomParticipantAuthorizer = (
  context: RealtimeRoomDataReceivedContext
) => boolean | Promise<boolean>;

export type RealtimeWireData = string | Uint8Array;

export interface RealtimeRoomDataChannelPublishOptions {
  readonly reliable?: boolean;
  readonly topic?: string;
  readonly destinationIdentities?: readonly string[];
}

export interface RealtimeRoomLocalParticipantLike {
  publishData(data: Uint8Array, options?: RealtimeRoomDataChannelPublishOptions): Promise<void> | void;
}

export interface RealtimeRoomLike {
  readonly localParticipant: RealtimeRoomLocalParticipantLike;
  on?(event: string, listener: (...args: unknown[]) => unknown): unknown;
  off?(event: string, listener: (...args: unknown[]) => unknown): unknown;
}

export interface RealtimeRoomParticipantLike {
  readonly identity?: string;
  readonly sid?: string;
  readonly name?: string;
  readonly metadata?: string;
}

export interface RealtimeRoomDataReceivedContext {
  readonly participant?: RealtimeRoomParticipantLike;
  readonly participantIdentity?: string;
  readonly participantSid?: string;
  readonly topic?: string;
  readonly kind?: string;
  readonly metadata?: JsonObject;
}

export type RealtimeRoomMediaKind = Extract<BinaryRealtimePartType, "audio" | "video">;
export type RealtimeRoomMediaPayload = string | Uint8Array | ArrayBuffer;

export interface RealtimeRoomMediaTrackLike {
  readonly id?: string;
  readonly sid?: string;
  readonly kind?: RealtimeRoomMediaKind;
  readonly source?: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly participantIdentity?: string;
  readonly participantSid?: string;
  readonly metadata?: JsonObject;
}

export interface RealtimeRoomMediaTrackEmitterLike {
  on?(event: string, listener: (...args: unknown[]) => unknown): unknown;
  off?(event: string, listener: (...args: unknown[]) => unknown): unknown;
  addEventListener?(event: string, listener: (...args: unknown[]) => unknown): unknown;
  removeEventListener?(event: string, listener: (...args: unknown[]) => unknown): unknown;
}

export interface RealtimeRoomMediaFrame {
  readonly kind: RealtimeRoomMediaKind;
  readonly data?: RealtimeRoomMediaPayload;
  readonly url?: string;
  readonly mimeType?: string;
  readonly track?: RealtimeRoomMediaTrackLike;
  readonly participant?: RealtimeRoomParticipantLike;
  readonly participantIdentity?: string;
  readonly participantSid?: string;
  readonly sequence?: number;
  readonly timestampMs?: number;
  readonly durationMs?: number;
  readonly final?: boolean;
  readonly metadata?: JsonObject;
}

export interface RealtimeRoomMediaAppendOptions {
  readonly source?: RealtimeAppendOptions["source"];
  readonly metadata?: JsonObject;
}

export interface RealtimeMediaReadableStreamReaderLike<T = unknown> {
  read(): Promise<{ readonly done?: boolean; readonly value?: T }>;
  releaseLock?(): void;
  cancel?(reason?: unknown): Promise<void> | void;
}

export interface RealtimeMediaReadableStreamLike<T = unknown> {
  getReader(): RealtimeMediaReadableStreamReaderLike<T>;
}

export type RealtimeRoomMediaFrameSource =
  | AsyncIterable<unknown>
  | RealtimeMediaReadableStreamLike<unknown>;

export interface RealtimeRoomMediaTrackSubscriptionOptions {
  readonly track: RealtimeRoomMediaTrackLike & RealtimeRoomMediaTrackEmitterLike;
  readonly kind?: RealtimeRoomMediaKind;
  readonly participant?: RealtimeRoomParticipantLike;
  readonly participantIdentity?: string;
  readonly participantSid?: string;
  readonly frameEventName?: string;
  readonly endedEventName?: string;
  readonly source?: RealtimeAppendOptions["source"];
  readonly metadata?: JsonObject;
  readonly frameMetadata?: JsonObject;
  readonly commitOnFinalFrame?: boolean;
  readonly commitMetadata?: JsonObject;
}

export interface RealtimeRoomMediaTrackSubscription {
  readonly id: string;
  readonly trackId?: string;
  readonly participantIdentity?: string;
  readonly kind: RealtimeRoomMediaKind;
  readonly stop: () => void;
}

export interface RealtimeRoomMediaFrameSourceSubscriptionOptions {
  readonly frames: RealtimeRoomMediaFrameSource;
  readonly kind: RealtimeRoomMediaKind;
  readonly track?: RealtimeRoomMediaTrackLike;
  readonly participant?: RealtimeRoomParticipantLike;
  readonly participantIdentity?: string;
  readonly participantSid?: string;
  readonly source?: RealtimeAppendOptions["source"];
  readonly metadata?: JsonObject;
  readonly frameMetadata?: JsonObject;
  readonly commitOnFinalFrame?: boolean;
  readonly commitOnEnd?: boolean;
  readonly commitMetadata?: JsonObject;
}

export interface RealtimeRoomMediaFrameSourceSubscription extends RealtimeRoomMediaTrackSubscription {
  readonly closed: Promise<void>;
}

export interface BrowserRealtimeMediaStreamTrackLike {
  readonly id?: string;
  readonly kind: string;
  readonly label?: string;
  readonly enabled?: boolean;
  readonly muted?: boolean;
  readonly readyState?: string;
  stop?(): void;
  getSettings?(): Record<string, unknown>;
  getConstraints?(): Record<string, unknown>;
}

export interface BrowserRealtimeMediaStreamLike {
  readonly id?: string;
  getTracks?(): readonly BrowserRealtimeMediaStreamTrackLike[];
  getAudioTracks?(): readonly BrowserRealtimeMediaStreamTrackLike[];
  getVideoTracks?(): readonly BrowserRealtimeMediaStreamTrackLike[];
}

export interface BrowserRealtimeMediaDevicesLike {
  getUserMedia?(constraints: JsonObject): Promise<BrowserRealtimeMediaStreamLike>;
  getDisplayMedia?(constraints?: JsonObject): Promise<BrowserRealtimeMediaStreamLike>;
}

export interface BrowserRealtimeMediaTrackProcessorLike {
  readonly readable: RealtimeRoomMediaFrameSource;
}

export interface BrowserRealtimeMediaFrameContext {
  readonly rawFrame: unknown;
  readonly browserTrack: BrowserRealtimeMediaStreamTrackLike;
  readonly omegaTrack: RealtimeRoomMediaTrackLike;
  readonly kind: RealtimeRoomMediaKind;
  readonly sequence: number;
  readonly participantIdentity?: string;
  readonly participantSid?: string;
}

export type BrowserRealtimeMediaTrackProcessorFactory = (
  track: BrowserRealtimeMediaStreamTrackLike
) => BrowserRealtimeMediaTrackProcessorLike | RealtimeRoomMediaFrameSource | Promise<BrowserRealtimeMediaTrackProcessorLike | RealtimeRoomMediaFrameSource>;

export type BrowserRealtimeMediaFrameMapper = (
  frame: unknown,
  context: BrowserRealtimeMediaFrameContext
) => RealtimeRoomMediaPayload | RealtimeRoomMediaFrame | undefined | Promise<RealtimeRoomMediaPayload | RealtimeRoomMediaFrame | undefined>;

export interface BrowserRealtimeMediaTrackSourceOptions {
  readonly track: BrowserRealtimeMediaStreamTrackLike;
  readonly processor?: BrowserRealtimeMediaTrackProcessorLike | RealtimeRoomMediaFrameSource;
  readonly processorFactory?: BrowserRealtimeMediaTrackProcessorFactory;
  readonly processorConstructor?: new (options: { readonly track: BrowserRealtimeMediaStreamTrackLike }) => BrowserRealtimeMediaTrackProcessorLike;
  readonly participantIdentity?: string;
  readonly participantSid?: string;
  readonly source?: string;
  readonly mimeType?: string;
  readonly metadata?: JsonObject;
  readonly frameMetadata?: JsonObject;
  readonly mapFrame?: BrowserRealtimeMediaFrameMapper;
  readonly closeRawFrames?: boolean;
  readonly skipUnmappedFrames?: boolean;
}

export interface BrowserRealtimeMediaTrackSource {
  readonly kind: RealtimeRoomMediaKind;
  readonly browserTrack: BrowserRealtimeMediaStreamTrackLike;
  readonly track: RealtimeRoomMediaTrackLike;
  readonly frames: RealtimeRoomMediaFrameSource;
  stop(): void;
}

export interface BrowserRealtimeMediaCaptureOptions extends Omit<BrowserRealtimeMediaTrackSourceOptions, "track" | "processor"> {
  readonly mediaDevices?: BrowserRealtimeMediaDevicesLike;
  readonly constraints?: JsonObject;
  readonly displayMedia?: boolean;
}

export interface BrowserRealtimeMediaCapture {
  readonly stream: BrowserRealtimeMediaStreamLike;
  readonly sources: readonly BrowserRealtimeMediaTrackSource[];
  stop(): void;
}

export interface BrowserRealtimeMediaCaptureSubscriptionOptions extends BrowserRealtimeMediaCaptureOptions {
  readonly adapter: RealtimeRoomDataChannelAdapter;
  readonly appendSource?: RealtimeAppendOptions["source"];
  readonly subscriptionMetadata?: JsonObject;
  readonly commitOnFinalFrame?: boolean;
  readonly commitOnEnd?: boolean;
  readonly commitMetadata?: JsonObject;
}

export interface BrowserRealtimeMediaCaptureSubscription {
  readonly capture: BrowserRealtimeMediaCapture;
  readonly subscriptions: readonly RealtimeRoomMediaFrameSourceSubscription[];
  readonly closed: Promise<void[]>;
  stop(): void;
}

export interface RealtimeRoomDataChannelAdapterOptions extends Omit<RealtimeDataChannelBridgeOptions, "send" | "transport" | "channelId"> {
  readonly room: RealtimeRoomLike;
  readonly topic?: string;
  readonly channelId?: string;
  readonly transport?: RealtimeTransportDescriptor;
  readonly incomingEventName?: string;
  /**
   * Merged into each publish. `destinationIdentities` names who receives the replies, in place of the participants
   * the policy admits; an empty list publishes nothing, because LiveKit sends an empty list to the whole room.
   */
  readonly publishOptions?: RealtimeRoomDataChannelPublishOptions;
  readonly send?: RealtimeDataChannelSend;
  /**
   * Who may drive the session: its owner, or every participant you let in. Data from anyone else, or with no
   * identity, is dropped with no reply, and replies go only to these identities. The adapter needs this,
   * `authorizeParticipant` or `allowAnyParticipant: true`, and throws without one. The list also decides whose media
   * frames the session hears: a frame that names another participant is dropped and never commits a turn. A frame that
   * names no participant is appended as your own.
   */
  readonly allowedParticipantIdentities?: readonly string[];
  /**
   * Your own check on the sender, after `allowedParticipantIdentities`; data it rejects is dropped with no reply. Only
   * `true` admits the data: a callback that throws or rejects counts as a rejection. Replies go to the participants
   * it has admitted, and to no one before the first. It also runs on media frames, with a `participant` built from
   * the frame's identity when the frame has none; that never adds anyone to the participants who receive replies.
   */
  readonly authorizeParticipant?: RealtimeRoomParticipantAuthorizer;
  /**
   * Opens the room: every participant on the topic may drive the session, and replies go to the whole room. It
   * cannot be combined with `allowedParticipantIdentities` or `authorizeParticipant`.
   * @default false
   */
  readonly allowAnyParticipant?: boolean;
}

export interface RealtimeAppendOptions {
  readonly source?: "user" | "system" | "transport" | "frontend";
  readonly metadata?: JsonObject;
}

export interface RealtimeCommitOptions {
  readonly metadata?: JsonObject;
}

export interface RealtimeInterruptOptions {
  /**
   * Who interrupted, recorded on `realtime.response.interrupted`. `session.interrupt` records `manual` when it
   * is absent; a transport binding's `interrupt()`, the data channel and the turn detector record `transport`.
   * @default "manual"
   */
  readonly source?: "user" | "system" | "transport" | "manual";
  /** Why, recorded on the event; the interrupted turn ends with the error `Realtime turn interrupted: <reason>.` */
  readonly reason?: string;
  /** How sure the detector was that the caller spoke, from 0 to 1. Recorded as given. */
  readonly probability?: number;
  /** Where in the answer the caller spoke, in milliseconds. Recorded as given. */
  readonly atOffsetMs?: number;
  /** Recorded with the rest on `realtime.response.interrupted`. */
  readonly metadata?: JsonObject;
}

export interface RealtimeTurnResult {
  readonly turnId: string;
  readonly turnIndex: number;
  readonly output: RunOutput;
  readonly interrupted: boolean;
}

export type RealtimeInterruptPropagationHandler = (
  event: RealtimeEvent,
  options: RealtimeInterruptOptions
) => Promise<void> | void;

export interface RealtimeTransportTrackSource {
  readonly id?: string;
  readonly kind?: RealtimeRoomMediaKind;
  readonly track: RealtimeRoomMediaTrackLike & RealtimeRoomMediaTrackEmitterLike;
  readonly participant?: RealtimeRoomParticipantLike;
  readonly participantIdentity?: string;
  readonly participantSid?: string;
  readonly frameEventName?: string;
  readonly endedEventName?: string;
  readonly source?: RealtimeAppendOptions["source"];
  readonly metadata?: JsonObject;
  readonly frameMetadata?: JsonObject;
  readonly commitOnFinalFrame?: boolean;
  readonly commitMetadata?: JsonObject;
}

export interface RealtimeTransportFrameSource {
  readonly id?: string;
  readonly frames: RealtimeRoomMediaFrameSource;
  readonly kind: RealtimeRoomMediaKind;
  readonly track?: RealtimeRoomMediaTrackLike;
  readonly participant?: RealtimeRoomParticipantLike;
  readonly participantIdentity?: string;
  readonly participantSid?: string;
  readonly source?: RealtimeAppendOptions["source"];
  readonly metadata?: JsonObject;
  readonly frameMetadata?: JsonObject;
  readonly commitOnFinalFrame?: boolean;
  readonly commitOnEnd?: boolean;
  readonly commitMetadata?: JsonObject;
}

export type RealtimeTransportMediaSource =
  | RealtimeTransportTrackSource
  | RealtimeTransportFrameSource;

export interface RealtimeTransportStatsSampleContext {
  readonly adapter: RealtimeRoomDataChannelAdapter;
  readonly session: OmegaRealtimeSession;
}

export interface RealtimeTransportStatsPoller {
  readonly id?: string;
  readonly source?: string;
  readonly metadata?: JsonObject;
  sample(
    context: RealtimeTransportStatsSampleContext
  ): RealtimeTransportStatsSnapshot |
    readonly RealtimeTransportStatsSnapshot[] |
    undefined |
    Promise<RealtimeTransportStatsSnapshot | readonly RealtimeTransportStatsSnapshot[] | undefined>;
}

export interface RealtimeTransportInterruptSink {
  readonly id?: string;
  readonly metadata?: JsonObject;
  interrupt(event: RealtimeEvent, options: RealtimeInterruptOptions): Promise<void> | void;
}

export interface RealtimeTransportBindingOptions {
  readonly adapter: RealtimeRoomDataChannelAdapter;
  readonly media?: readonly RealtimeTransportMediaSource[];
  readonly statsPollers?: readonly RealtimeTransportStatsPoller[];
  readonly interruptSinks?: readonly RealtimeTransportInterruptSink[];
  readonly metadata?: JsonObject;
  readonly autoStartMedia?: boolean;
}

export interface RealtimeTransportStatsPollResult {
  readonly pollerId?: string;
  readonly event?: RealtimeEvent;
  readonly sampleCount: number;
  readonly skipped: boolean;
}

export interface RealtimeTransportInterruptResult {
  readonly event: RealtimeEvent;
  readonly propagatedSinkIds: readonly string[];
}

export type RealtimeTransportCallDirection = "inbound" | "outbound" | "internal" | "unknown";

export interface RealtimeTransportPeerLike {
  readonly id?: string;
  readonly identity?: string;
  readonly sid?: string;
  readonly name?: string;
  readonly metadata?: JsonObject;
}

export interface RealtimeTransportCallLike {
  readonly id?: string;
  readonly provider?: string;
  readonly direction?: RealtimeTransportCallDirection;
  readonly from?: string;
  readonly to?: string;
  readonly state?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly metadata?: JsonObject;
}

export interface RealtimeTransportAdapterTrackBinding extends Omit<RealtimeTransportTrackSource, "participant" | "metadata"> {
  readonly peer?: RealtimeTransportPeerLike;
  readonly call?: RealtimeTransportCallLike;
  readonly metadata?: JsonObject;
}

export interface RealtimeTransportAdapterFrameSourceBinding extends Omit<RealtimeTransportFrameSource, "participant" | "metadata"> {
  readonly peer?: RealtimeTransportPeerLike;
  readonly call?: RealtimeTransportCallLike;
  readonly metadata?: JsonObject;
}

export interface RealtimeTransportAdapterStatsPoller extends RealtimeTransportStatsPoller {
  readonly peer?: RealtimeTransportPeerLike;
  readonly call?: RealtimeTransportCallLike;
}

export interface RealtimeTransportInterruptControllerContext {
  readonly event: RealtimeEvent;
  readonly options: RealtimeInterruptOptions;
  readonly peer?: RealtimeTransportPeerLike;
  readonly call?: RealtimeTransportCallLike;
  readonly metadata?: JsonObject;
}

export interface RealtimeTransportInterruptController {
  readonly id?: string;
  readonly peer?: RealtimeTransportPeerLike;
  readonly call?: RealtimeTransportCallLike;
  readonly metadata?: JsonObject;
  interrupt(context: RealtimeTransportInterruptControllerContext): Promise<void> | void;
}

export interface RealtimeTransportAdapterObjectBindingOptions {
  readonly adapter: RealtimeRoomDataChannelAdapter;
  readonly peer?: RealtimeTransportPeerLike;
  readonly call?: RealtimeTransportCallLike;
  readonly tracks?: readonly RealtimeTransportAdapterTrackBinding[];
  readonly frameSources?: readonly RealtimeTransportAdapterFrameSourceBinding[];
  readonly statsPollers?: readonly RealtimeTransportAdapterStatsPoller[];
  readonly interruptControllers?: readonly RealtimeTransportInterruptController[];
  readonly metadata?: JsonObject;
  readonly autoStartMedia?: boolean;
}

export interface RealtimeTurnSignalObservation {
  readonly signal: RealtimeTurnSignal;
  readonly evaluation: RealtimeTurnSignalEvaluation;
  readonly events: readonly RealtimeEvent[];
  readonly result?: RealtimeTurnResult;
}

export type RealtimeSpeechActivityEventKind = Extract<RealtimeTurnSignalKind, "audio_level" | "speech" | "silence" | "interruption">;

export interface RealtimeSpeechActivityEvent {
  readonly kind: RealtimeSpeechActivityEventKind;
  readonly timestampMs?: number;
  readonly source?: string;
  readonly probability?: number;
  readonly audioLevel?: number;
  readonly durationMs?: number;
  readonly metadata?: JsonObject;
}

export type RealtimeSpeechActivityFrameDetector = (
  frame: RealtimeRoomMediaFrame
) => RealtimeSpeechActivityEvent | undefined | Promise<RealtimeSpeechActivityEvent | undefined>;

export interface RealtimeSpeechActivityDriverInput {
  readonly session: OmegaRealtimeSession;
  readonly activityStream?: AsyncIterable<RealtimeSpeechActivityEvent> | readonly RealtimeSpeechActivityEvent[];
  readonly frames?: AsyncIterable<RealtimeRoomMediaFrame> | readonly RealtimeRoomMediaFrame[];
  readonly appendFrames?: boolean;
  readonly frameDetector?: RealtimeSpeechActivityFrameDetector;
  readonly source?: string;
  readonly timestampMs?: number;
  readonly timestampStepMs?: number;
  readonly metadata?: JsonObject;
  readonly signal?: AbortSignal;
  readonly onObservation?: (observation: RealtimeTurnSignalObservation) => Promise<void> | void;
}

export interface RealtimeSpeechActivityDriverResult {
  readonly observations: readonly RealtimeTurnSignalObservation[];
  readonly eventCount: number;
  readonly frameCount: number;
  readonly committedTurnCount: number;
  readonly interruptedResponseCount: number;
  readonly completed: boolean;
  readonly result?: RealtimeTurnResult;
}

export interface RealtimeAudioStreamFromMediaFramesOptions {
  readonly frames: AsyncIterable<RealtimeRoomMediaFrame> | readonly RealtimeRoomMediaFrame[];
  readonly decodeStringData?: "base64";
  readonly skipEmpty?: boolean;
  readonly signal?: AbortSignal;
}

export interface RealtimeMediaFrameFanoutOptions {
  readonly frames: AsyncIterable<RealtimeRoomMediaFrame> | readonly RealtimeRoomMediaFrame[];
  readonly branchCount: number;
  readonly maxBufferedFramesPerBranch?: number;
  readonly signal?: AbortSignal;
}

export interface RealtimeMediaFrameFanout {
  readonly branches: readonly AsyncIterable<RealtimeRoomMediaFrame>[];
  cancel(reason?: unknown): void;
}

export interface RealtimeMediaFrameSpeechInputDriverInput {
  readonly session: OmegaRealtimeSession;
  readonly speech: OmegaSpeechProvider;
  readonly frames: AsyncIterable<RealtimeRoomMediaFrame> | readonly RealtimeRoomMediaFrame[];
  readonly appendFrames?: boolean;
  readonly frameDetector?: RealtimeSpeechActivityFrameDetector;
  readonly decodeStringData?: RealtimeAudioStreamFromMediaFramesOptions["decodeStringData"];
  readonly transcribe?: Omit<OmegaSpeechTranscribeStreamInput, "audio" | "audioStream">;
  readonly activitySource?: string;
  readonly transcriptionSource?: string;
  readonly timestampMs?: number;
  readonly timestampStepMs?: number;
  readonly maxBufferedFramesPerBranch?: number;
  readonly metadata?: JsonObject;
  readonly signal?: AbortSignal;
  readonly onActivityObservation?: (observation: RealtimeTurnSignalObservation) => Promise<void> | void;
  readonly onTranscriptionObservation?: (
    observation: RealtimeTurnSignalObservation,
    state: RealtimeSpeechTranscriptionObservationState
  ) => Promise<void> | void;
}

export interface RealtimeMediaFrameSpeechInputDriverResult {
  readonly activity: RealtimeSpeechActivityDriverResult;
  readonly transcription: RealtimeSpeechTranscriptionDriverResult;
  readonly transcript: string;
  readonly completed: boolean;
  readonly result?: RealtimeTurnResult;
}

export type RealtimeMediaFrameSpeechInputStreamEvent =
  | {
      readonly kind: "realtime.media_frame_speech_input.started";
      readonly sessionId: string;
      readonly speechProviderId: string;
      readonly activitySource: string;
      readonly transcriptionSource: string;
      readonly metadata?: JsonObject;
    }
  | {
      readonly kind: "realtime.media_frame_speech_input.activity_started";
      readonly source: string;
    }
  | {
      readonly kind: "realtime.media_frame_speech_input.activity_observation";
      readonly observation: RealtimeTurnSignalObservation;
    }
  | {
      readonly kind: "realtime.media_frame_speech_input.activity_completed";
      readonly result: RealtimeSpeechActivityDriverResult;
    }
  | {
      readonly kind: "realtime.media_frame_speech_input.transcription_started";
      readonly speechProviderId: string;
      readonly source: string;
    }
  | {
      readonly kind: "realtime.media_frame_speech_input.transcription_observation";
      readonly observation: RealtimeTurnSignalObservation;
      readonly transcript: string;
      readonly deltaCount: number;
    }
  | {
      readonly kind: "realtime.media_frame_speech_input.transcription_completed";
      readonly result: RealtimeSpeechTranscriptionDriverResult;
    }
  | {
      readonly kind: "realtime.media_frame_speech_input.completed";
      readonly result: RealtimeMediaFrameSpeechInputDriverResult;
    }
  | {
      readonly kind: "realtime.media_frame_speech_input.failed";
      readonly error: string;
    };

export interface RealtimeSpeechTranscriptionDriverInput {
  readonly session: OmegaRealtimeSession;
  readonly speech: OmegaSpeechProvider;
  readonly audio?: OmegaSpeechAudioInput;
  readonly audioStream?: AsyncIterable<OmegaSpeechAudioInput>;
  readonly transcribe?: Omit<OmegaSpeechTranscribeStreamInput, "audio" | "audioStream">;
  readonly source?: string;
  readonly timestampMs?: number;
  readonly timestampStepMs?: number;
  readonly metadata?: JsonObject;
  readonly signal?: AbortSignal;
  readonly onObservation?: (
    observation: RealtimeTurnSignalObservation,
    state: RealtimeSpeechTranscriptionObservationState
  ) => Promise<void> | void;
}

export interface RealtimeSpeechTranscriptionObservationState {
  readonly transcript: string;
  readonly deltaCount: number;
}

export interface RealtimeSpeechTranscriptionDriverResult {
  readonly observations: readonly RealtimeTurnSignalObservation[];
  readonly transcript: string;
  readonly deltaCount: number;
  readonly completed: boolean;
  readonly result?: RealtimeTurnResult;
}

export interface RealtimeReplayInterruption {
  readonly timestamp: string;
  readonly source?: string;
  readonly reason?: string;
  readonly probability?: number;
  readonly atOffsetMs?: number;
  readonly metadata?: JsonObject;
}

export interface RealtimeReplayTurn {
  readonly turnId: string;
  readonly turnIndex: number;
  readonly committedAt: string;
  readonly responseStartedAt?: string;
  readonly responseCompletedAt?: string;
  readonly responseCancelledAt?: string;
  readonly responseFailedAt?: string;
  readonly inputParts: JsonObject[];
  readonly modelStreamEvents: JsonObject[];
  readonly responseDeltas: JsonObject[];
  readonly output?: JsonObject;
  readonly runId?: string;
  readonly traceId?: string;
  readonly interrupted: boolean;
  readonly interruptions: RealtimeReplayInterruption[];
  readonly error?: string;
}

export interface RealtimeReplay {
  readonly sessionId: string;
  readonly status: RealtimeSessionStatus;
  readonly startedAt?: string;
  readonly closedAt?: string;
  readonly turns: RealtimeReplayTurn[];
  readonly timeline: RealtimeEvent[];
}

/** Options for `OmegaRealtimeSession`. Only `agent` is required. */
export interface OmegaRealtimeSessionOptions {
  /** The agent that answers each turn. */
  readonly agent: AgentSpec;
  /** The runtime that runs the agent. Defaults to a new `OmegaRuntime` with default settings. */
  readonly runtime?: OmegaRuntime;
  /**
   * Session id. Also the session id of each turn's agent run. Defaults to a generated `rt_session` id.
   */
  readonly sessionId?: string;
  /** User id for each turn's run. */
  readonly userId?: string;
  /** Workspace id for each turn's run. */
  readonly workspaceId?: string;
  /** Recorded on `realtime.session.started` and added to each turn's run metadata. */
  readonly metadata?: JsonObject;
  /** Describes the transport carrying the session. Recorded on start. */
  readonly transport?: RealtimeTransportDescriptor;
  /** Server dispatch details. Recorded on start and added to each turn's run metadata. */
  readonly dispatch?: RealtimeServerDispatchMetadata;
  /** Server job details. Recorded on start and added to each turn's run metadata. */
  readonly job?: RealtimeServerJobMetadata;
  /** Transport stats to seed the rolling window with. */
  readonly transportStats?: readonly RealtimeTransportStatsSnapshot[];
  /**
   * How many transport stats snapshots to keep. Must be a positive integer.
   *
   * @default 128
   */
  readonly transportStatsWindowSize?: number;
  /**
   * Turn detection and interruption settings. Defaults to manual turn detection with interruption
   * enabled.
   */
  readonly turnHandling?: RealtimeTurnHandlingOptions;
  /**
   * Where events go. Defaults to a new `InMemoryRealtimeEventSink`. `events()` reads back only from a
   * sink that can list.
   */
  readonly eventSink?: RealtimeEventSink;
  /**
   * Whether `realtime.input.appended` events record each part in full (`content`) or a summary
   * (`metadata`).
   *
   * @default "metadata"
   */
  readonly recordingMode?: RealtimeRecordingMode;
}

/**
 * A realtime conversation with one agent: append input, commit turns, interrupt responses, and record
 * each step as an event.
 *
 * The session starts itself on the first `appendInput`, `commitTurn`, `observeTurnSignal` or
 * `recordTransportStats`. Each committed turn runs the agent once on everything appended since the last
 * turn, streaming model deltas as `realtime.response.delta` events. Only one turn runs at a time.
 *
 * @example
 * ```ts
 * import { OmegaRealtimeSession } from "@omega/core";
 *
 * const session = new OmegaRealtimeSession({ agent, runtime });
 * await session.appendInput("What is on my calendar today?");
 * const turn = await session.commitTurn();
 * console.log(turn.output.content);
 * await session.close();
 * ```
 */
export class OmegaRealtimeSession {
  /** The agent that answers each turn. */
  readonly agent: AgentSpec;
  /** The session id. */
  readonly sessionId: string;
  /** The runtime that runs each turn. */
  readonly runtime: OmegaRuntime;
  /** User id for each turn's run. */
  readonly userId?: string;
  /** Workspace id for each turn's run. */
  readonly workspaceId?: string;
  /** Session metadata. */
  readonly metadata?: JsonObject;
  /** The transport descriptor. */
  readonly transport?: RealtimeTransportDescriptor;
  /** Server dispatch details. */
  readonly dispatch?: RealtimeServerDispatchMetadata;
  /** Server job details. */
  readonly job?: RealtimeServerJobMetadata;
  /** The resolved turn handling options. */
  readonly turnHandling: RealtimeTurnHandlingOptions;

  private readonly eventSink: RealtimeEventSink;
  private readonly recordingMode: RealtimeRecordingMode;
  private readonly inputBuffer: ContentPart[] = [];
  private readonly interruptedTurns = new Set<string>();
  private readonly transportStatsWindowSize: number;
  private readonly transportStatsBuffer: RealtimeTransportStatsSnapshot[] = [];
  private transportStatsRecordedCount = 0;
  private turnSignalState: RealtimeTurnSignalDetectorState = { signalCount: 0 };
  private statusValue: RealtimeSessionStatus = "idle";
  /**
   * The `realtime.session.started` record while it is in flight. `status` reads `"active"` from the
   * moment a start begins, so a call that only checked for `"idle"` could run ahead of a start that had
   * not finished; every lazy-start site awaits this promise instead (see {@link beginStart}).
   */
  private startPending: Promise<void> | undefined;
  private turnIndex = 0;
  private activeTurnId: string | undefined;
  private activeTurnAbortController: AbortController | undefined;

  /**
   * @param options - The agent and the session settings.
   */
  constructor(options: OmegaRealtimeSessionOptions) {
    this.agent = options.agent;
    this.runtime = options.runtime ?? new OmegaRuntime();
    this.sessionId = options.sessionId ?? createId("rt_session");
    this.eventSink = options.eventSink ?? new InMemoryRealtimeEventSink();
    this.recordingMode = options.recordingMode ?? "metadata";
    this.turnHandling = options.turnHandling ?? {
      turnDetection: { mode: "manual" },
      interruption: { enabled: true, mode: "manual" }
    };
    if (options.userId !== undefined) {
      this.userId = options.userId;
    }
    if (options.workspaceId !== undefined) {
      this.workspaceId = options.workspaceId;
    }
    if (options.metadata !== undefined) {
      this.metadata = options.metadata;
    }
    if (options.transport !== undefined) {
      this.transport = options.transport;
    }
    if (options.dispatch !== undefined) {
      this.dispatch = options.dispatch;
    }
    if (options.job !== undefined) {
      this.job = options.job;
    }
    this.transportStatsWindowSize = normalizeRealtimeTransportStatsWindowSize(options.transportStatsWindowSize);
    if (options.transportStats !== undefined) {
      this.appendTransportStats(options.transportStats);
    }
  }

  /** The session's current status. */
  get status(): RealtimeSessionStatus {
    return this.statusValue;
  }

  /** A copy of the input appended since the last committed turn. */
  get pendingInput(): readonly ContentPart[] {
    return [...this.inputBuffer];
  }

  /** The id of the turn that is running, if one is. */
  get currentTurnId(): string | undefined {
    return this.activeTurnId;
  }

  /** A copy of the rolling window of transport stats. */
  get transportStats(): readonly RealtimeTransportStatsSnapshot[] {
    return [...this.transportStatsBuffer];
  }

  /** Transport stats snapshots recorded in total, including those that left the window. */
  get transportStatsTotalSamples(): number {
    return this.transportStatsRecordedCount;
  }

  /**
   * Start the session (records `realtime.session.started`). Idempotent: a session that is already
   * started returns at once, and a call made while a start is in flight waits for that start.
   * `appendInput`, `commitTurn`, `observeTurnSignal` and `recordTransportStats` start an idle session
   * themselves.
   */
  async start(): Promise<void> {
    this.assertNotClosed();
    await this.beginStart();
  }

  /**
   * Begin the start of an idle session, or hand back the start already in flight; `undefined` once the
   * session is started. Synchronous up to the returned promise, so callers that arrive together (an
   * append and a commit delivered by one room event on a cold session) await the SAME promise and resume
   * in the order they were called: the append buffers its parts before the commit reads the buffer.
   */
  private beginStart(): Promise<void> | undefined {
    if (this.startPending !== undefined) {
      return this.startPending;
    }
    if (this.statusValue !== "idle") {
      return undefined;
    }

    this.validateTurnHandling();
    this.statusValue = "active";
    const pending = this.record("realtime.session.started", {
      agentId: this.agent.id,
      status: this.statusValue,
      turnHandling: toJsonObject(this.turnHandling),
      ...(this.transport !== undefined ? { transport: toJsonObject(this.transport) } : {}),
      ...(this.dispatch !== undefined ? { dispatch: toJsonObject(this.dispatch) } : {}),
      ...(this.job !== undefined ? { job: toJsonObject(this.job) } : {}),
      ...(this.transportStatsBuffer.length ? { transportStats: this.transportStatsBuffer.map(toJsonObject) } : {}),
      ...(this.transportStatsRecordedCount ? { transportStatsTotalSamples: this.transportStatsRecordedCount } : {}),
      ...(this.metadata !== undefined ? { metadata: this.metadata } : {})
    }).then(() => undefined);
    this.startPending = pending;
    const settled = (): void => {
      if (this.startPending === pending) {
        this.startPending = undefined;
      }
    };
    pending.then(settled, settled);
    return pending;
  }

  /**
   * Adds input to the next turn and records one `realtime.input.appended` event per part.
   *
   * @param input - Text, a content part or several parts.
   * @param options - The source (default `user`) and metadata to record.
   * @returns The recorded events.
   * @throws Error - When the session is closed.
   */
  async appendInput(input: RealtimeInput, options: RealtimeAppendOptions = {}): Promise<RealtimeEvent[]> {
    this.assertNotClosed();
    const starting = this.beginStart();
    if (starting !== undefined) {
      await starting;
    }

    const parts = normalizeInput(input);
    // Buffer every part before recording any of them, so a commit that runs while these records are in
    // flight commits the whole append rather than its first part.
    this.inputBuffer.push(...parts);
    const events: RealtimeEvent[] = [];
    for (const part of parts) {
      events.push(
        await this.record("realtime.input.appended", {
          status: this.statusValue,
          source: options.source ?? "user",
          part: this.recordingMode === "content" ? toJsonObject(part) : summarizePart(part),
          ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
        })
      );
    }
    return events;
  }

  /**
   * Drops the pending input and records `realtime.input.cleared` with how many parts were dropped.
   *
   * @param reason - Recorded on the event.
   * @throws Error - When the session is closed.
   */
  async clearInput(reason?: string): Promise<void> {
    this.assertNotClosed();
    const count = this.inputBuffer.length;
    this.inputBuffer.length = 0;
    await this.record("realtime.input.cleared", {
      count,
      ...(reason !== undefined ? { reason } : {})
    });
  }

  /**
   * Adds transport stats snapshots to the rolling window and records a `realtime.transport.stats`
   * event.
   *
   * @param stats - One snapshot or several.
   * @param options - The source (default `transport`) and metadata.
   * @returns The recorded event.
   * @throws Error - When the session is closed or no snapshot is given.
   */
  async recordTransportStats(
    stats: RealtimeTransportStatsSnapshot | readonly RealtimeTransportStatsSnapshot[],
    options: RealtimeTransportStatsRecordOptions = {}
  ): Promise<RealtimeEvent> {
    this.assertNotClosed();
    const starting = this.beginStart();
    if (starting !== undefined) {
      await starting;
    }

    const snapshots = Array.isArray(stats) ? [...stats] : [stats];
    if (!snapshots.length) {
      throw new Error(`Realtime transport stats must include at least one snapshot for session ${this.sessionId}.`);
    }
    this.appendTransportStats(snapshots);
    return this.record("realtime.transport.stats", {
      status: this.statusValue,
      source: options.source ?? "transport",
      transportStats: snapshots.map(toJsonObject),
      totalSamples: this.transportStatsRecordedCount,
      ...(this.activeTurnId !== undefined ? { turnId: this.activeTurnId } : {}),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
    });
  }

  /**
   * Runs the agent on the pending input as one turn, recording the turn and its response events, and
   * returns when the run ends. The status is `responding` meanwhile and `active` afterwards.
   *
   * @param options - Metadata for the turn's run.
   * @returns The turn id, index, run output, and whether it was interrupted.
   * @throws Error - When the session is closed, a turn is already running, or there is no pending
   * input. The run's own error is rethrown after `realtime.response.failed` (or `cancelled`, when
   * interrupted) is recorded.
   */
  async commitTurn(options: RealtimeCommitOptions = {}): Promise<RealtimeTurnResult> {
    this.assertNotClosed();
    const starting = this.beginStart();
    if (starting !== undefined) {
      await starting;
    }
    if (this.activeTurnId) {
      throw new Error(`Realtime session ${this.sessionId} already has an active response.`);
    }
    if (!this.inputBuffer.length) {
      throw new Error(`Cannot commit an empty realtime turn for session ${this.sessionId}.`);
    }

    const turnId = createId("rt_turn");
    const turnIndex = this.turnIndex + 1;
    this.turnIndex = turnIndex;
    const parts = this.inputBuffer.splice(0);
    const abortController = new AbortController();
    this.activeTurnAbortController = abortController;
    this.activeTurnId = turnId;
    this.statusValue = "responding";

    await this.record("realtime.turn.committed", {
      turnId,
      turnIndex,
      inputParts: parts.map((part) => summarizePart(part)),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
    });
    await this.record("realtime.response.started", {
      turnId,
      turnIndex,
      status: this.statusValue
    });

    try {
      const output = await this.runtime.run(
        this.agent,
        this.toRunInput(parts, turnId, turnIndex, options.metadata, abortController.signal),
        {
          signal: abortController.signal,
          onModelStreamEvent: async (event) => {
            await this.recordRealtimeModelStreamEvent(turnId, turnIndex, event);
          }
        }
      );
      const interrupted = this.interruptedTurns.has(turnId);
      await this.record("realtime.response.completed", {
        turnId,
        turnIndex,
        runId: output.id,
        traceId: output.traceId,
        interrupted,
        output: summarizeContent(output.content)
      });
      return { turnId, turnIndex, output, interrupted };
    } catch (error) {
      const interrupted = this.interruptedTurns.has(turnId) && abortController.signal.aborted;
      await this.record(interrupted ? "realtime.response.cancelled" : "realtime.response.failed", {
        turnId,
        turnIndex,
        ...(interrupted ? { interrupted: true } : {}),
        error: maskedEventErrorText(error instanceof Error ? error.message : String(error)) // masked once for the stored event; the thrown `error` keeps its message
      });
      throw error;
    } finally {
      this.interruptedTurns.delete(turnId);
      if (this.activeTurnId === turnId) {
        this.activeTurnId = undefined;
      }
      if (this.activeTurnAbortController === abortController) {
        this.activeTurnAbortController = undefined;
      }
      this.restoreActiveAfterTurn();
    }
  }

  /**
   * Interrupts the running turn, if any: its run is aborted and it ends as cancelled. Records
   * `realtime.response.interrupted` and sets the status to `interrupted`.
   *
   * @param options - A reason string, or the source, reason, probability and offset to record.
   * @returns The recorded event.
   * @throws Error - When the session is closed.
   */
  async interrupt(options: RealtimeInterruptOptions | string = {}): Promise<RealtimeEvent> {
    this.assertNotClosed();
    const normalized = typeof options === "string" ? { reason: options } : options;
    if (this.activeTurnId) {
      this.interruptedTurns.add(this.activeTurnId);
      this.activeTurnAbortController?.abort(new Error(`Realtime turn interrupted: ${normalized.reason ?? "interrupt"}.`));
    }
    this.statusValue = "interrupted";
    return this.record("realtime.response.interrupted", {
      ...(this.activeTurnId !== undefined ? { turnId: this.activeTurnId } : {}),
      source: normalized.source ?? "manual",
      ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
      ...(normalized.probability !== undefined ? { probability: normalized.probability } : {}),
      ...(normalized.atOffsetMs !== undefined ? { atOffsetMs: normalized.atOffsetMs } : {}),
      ...(normalized.metadata !== undefined ? { metadata: normalized.metadata } : {})
    });
  }

  private async recordRealtimeModelStreamEvent(turnId: string, turnIndex: number, event: ModelStreamEvent): Promise<void> {
    const modelStreamEvent = modelStreamEventToJson(event);
    await this.record("realtime.response.model_stream", {
      turnId,
      turnIndex,
      modelStreamEvent
    });
    if (event.kind === "model.stream.delta" && event.content !== undefined) {
      await this.record("realtime.response.delta", {
        turnId,
        turnIndex,
        content: summarizeContent(event.content),
        ...(typeof event.content === "string" ? { textDelta: event.content } : {})
      });
    }
  }

  /**
   * Feeds one turn signal to the turn detector and carries out what it decides: append a final
   * transcript, interrupt the running response, or commit the turn.
   *
   * @param signal - The signal.
   * @returns The evaluation, the events recorded and, when a turn was committed, its result.
   * @throws Error - When the session is closed.
   */
  async observeTurnSignal(signal: RealtimeTurnSignal): Promise<RealtimeTurnSignalObservation> {
    this.assertNotClosed();
    const starting = this.beginStart();
    if (starting !== undefined) {
      await starting;
    }

    const normalized = normalizeRealtimeTurnSignal(signal, this.turnSignalState);
    const evaluation = evaluateRealtimeTurnSignal(normalized, {
      status: this.statusValue,
      pendingInputCount: this.inputBuffer.length,
      activeResponse: this.activeTurnId !== undefined,
      turnHandling: this.turnHandling,
      state: this.turnSignalState
    });
    this.turnSignalState = evaluation.state;

    const events: RealtimeEvent[] = [
      await this.record("realtime.turn.signal", {
        signal: realtimeTurnSignalToJson(normalized),
        mode: evaluation.mode,
        state: realtimeTurnSignalDetectorStateToJson(evaluation.state),
        actions: evaluation.actions.map(realtimeTurnSignalActionToJson),
        evidence: evaluation.evidence
      })
    ];

    let result: RealtimeTurnResult | undefined;
    for (const action of evaluation.actions) {
      if (action.kind === "append_transcript") {
        const text = normalized.text?.trim();
        if (text) {
          events.push(...await this.appendInput({
            type: "text",
            text,
            metadata: {
              realtimeTurnSignal: realtimeTurnSignalToJson(normalized),
              action: realtimeTurnSignalActionToJson(action)
            }
          }, {
            source: "transport",
            metadata: {
              realtimeTurnSignal: realtimeTurnSignalToJson(normalized),
              action: realtimeTurnSignalActionToJson(action)
            }
          }));
        }
        continue;
      }

      if (action.kind === "interrupt_response") {
        events.push(await this.interrupt({
          source: "transport",
          reason: action.reason,
          probability: action.confidence,
          ...(normalized.timestampMs !== undefined ? { atOffsetMs: normalized.timestampMs } : {}),
          metadata: {
            realtimeTurnSignal: realtimeTurnSignalToJson(normalized),
            action: realtimeTurnSignalActionToJson(action)
          }
        }));
        continue;
      }

      if (action.kind === "commit_turn" && this.activeTurnId === undefined && this.inputBuffer.length > 0) {
        events.push(await this.record("realtime.turn.detected", {
          signal: realtimeTurnSignalToJson(normalized),
          action: realtimeTurnSignalActionToJson(action),
          mode: evaluation.mode,
          state: realtimeTurnSignalDetectorStateToJson(evaluation.state),
          evidence: evaluation.evidence
        }));
        result = await this.commitTurn({
          metadata: {
            endpoint: "turn-signal",
            turnDetection: {
              mode: evaluation.mode,
              signal: realtimeTurnSignalToJson(normalized),
              action: realtimeTurnSignalActionToJson(action)
            }
          }
        });
        this.turnSignalState = resetRealtimeTurnSignalDetectorState(this.turnSignalState, normalized.timestampMs);
      }
    }

    return {
      signal: normalized,
      evaluation,
      events,
      ...(result !== undefined ? { result } : {})
    };
  }

  /**
   * Closes the session: aborts a running turn, drops pending input and records
   * `realtime.session.closed`. Closing twice does nothing.
   *
   * @param reason - Recorded on the event.
   */
  async close(reason?: string): Promise<void> {
    if (this.statusValue === "closed") {
      return;
    }

    const previousStatus = this.statusValue;
    this.activeTurnAbortController?.abort(new Error(`Realtime session closed${reason !== undefined ? `: ${reason}` : ""}.`));
    this.activeTurnAbortController = undefined;
    this.inputBuffer.length = 0;
    this.activeTurnId = undefined;
    this.statusValue = "closed";
    await this.record("realtime.session.closed", {
      previousStatus,
      ...(reason !== undefined ? { reason } : {})
    });
  }

  /** Returns this session's events from the event sink. Empty when the sink cannot list. */
  async events(): Promise<RealtimeEvent[]> {
    if (isRealtimeEventStore(this.eventSink)) {
      return this.eventSink.list(this.sessionId);
    }
    return [];
  }

  private toRunInput(
    parts: readonly ContentPart[],
    turnId: string,
    turnIndex: number,
    metadata?: JsonObject,
    signal?: AbortSignal
  ): RunInput {
    return {
      input: [...parts],
      sessionId: this.sessionId,
      ...(this.userId !== undefined ? { userId: this.userId } : {}),
      ...(this.workspaceId !== undefined ? { workspaceId: this.workspaceId } : {}),
      ...(signal !== undefined ? { signal } : {}),
      metadata: {
        realtime: true,
        realtimeSessionId: this.sessionId,
        realtimeTurnId: turnId,
        realtimeTurnIndex: turnIndex,
        turnHandling: toJsonObject(this.turnHandling),
        ...(this.metadata ?? {}),
        ...(this.dispatch !== undefined ? { dispatch: toJsonObject(this.dispatch) } : {}),
        ...(this.job !== undefined ? { job: toJsonObject(this.job) } : {}),
        ...(this.transportStatsBuffer.length ? { transportStats: this.transportStatsBuffer.map(toJsonObject) } : {}),
        ...(this.transportStatsRecordedCount ? { transportStatsTotalSamples: this.transportStatsRecordedCount } : {}),
        ...(metadata ?? {})
      }
    };
  }

  private async record(kind: RealtimeEventKind, data: JsonObject): Promise<RealtimeEvent> {
    const event: RealtimeEvent = {
      id: createId("rt_evt"),
      sessionId: this.sessionId,
      kind,
      timestamp: nowIso(),
      data
    };
    await this.eventSink.record(event);
    return event;
  }

  private validateTurnHandling(): void {
    if (
      this.turnHandling.turnDetection?.mode === "realtime_llm" &&
      this.turnHandling.interruption?.enabled === false
    ) {
      throw new Error("Realtime LLM turn detection requires interruption.enabled to remain true.");
    }
  }

  private assertNotClosed(): void {
    if (this.statusValue === "closed") {
      throw new Error(`Realtime session ${this.sessionId} is closed.`);
    }
  }

  private restoreActiveAfterTurn(): void {
    if (this.statusValue !== "closed") {
      this.statusValue = "active";
    }
  }

  private appendTransportStats(stats: readonly RealtimeTransportStatsSnapshot[]): void {
    if (!stats.length) {
      return;
    }
    this.transportStatsRecordedCount += stats.length;
    this.transportStatsBuffer.push(...stats);
    if (this.transportStatsBuffer.length > this.transportStatsWindowSize) {
      this.transportStatsBuffer.splice(0, this.transportStatsBuffer.length - this.transportStatsWindowSize);
    }
  }
}

export async function driveRealtimeSpeechTranscription(
  input: RealtimeSpeechTranscriptionDriverInput
): Promise<RealtimeSpeechTranscriptionDriverResult> {
  const source = input.source ?? input.speech.id;
  const timestampStepMs = Math.max(1, Math.floor(input.timestampStepMs ?? 1));
  let timestampMs = input.timestampMs ?? 0;
  const observations: RealtimeTurnSignalObservation[] = [];
  let transcript = "";
  let deltaCount = 0;
  let result: RealtimeTurnResult | undefined;

  const nextTimestampMs = (): number => {
    const value = timestampMs;
    timestampMs += timestampStepMs;
    return value;
  };

  const observe = async (signal: RealtimeTurnSignal): Promise<void> => {
    realtimeThrowIfAborted(input.signal);
    const observation = await input.session.observeTurnSignal(signal);
    observations.push(observation);
    if (observation.result !== undefined) {
      result = observation.result;
    }
    await input.onObservation?.(observation, { transcript, deltaCount });
  };

  if (input.speech.transcribeStream !== undefined) {
    const transcription = createOmegaStreamingTranscriptionSession(realtimeSpeechTranscriptionSessionInput(input));
    for await (const event of transcription.events()) {
      if (event.kind === "speech.transcription.delta") {
        deltaCount += 1;
        transcript = transcription.transcript;
        await observe({
          kind: "transcript.partial",
          timestampMs: nextTimestampMs(),
          source,
          text: transcript,
          final: false,
          metadata: realtimeSpeechSignalMetadata(input.metadata, {
            speechProviderId: input.speech.id,
            speechEventKind: event.kind,
            textDelta: event.textDelta
          })
        });
        continue;
      }
      transcript = transcription.transcript;
      await observe({
        kind: "transcript.final",
        timestampMs: nextTimestampMs(),
        source,
        text: transcript,
        final: true,
        metadata: realtimeSpeechSignalMetadata(input.metadata, {
          speechProviderId: input.speech.id,
          speechEventKind: event.kind
        })
      });
      return {
        observations,
        transcript,
        deltaCount,
        completed: true,
        ...(result !== undefined ? { result } : {})
      };
    }
    throw new Error(`Speech provider ${input.speech.id} transcription stream ended without a completion event.`);
  }

  if (input.audio === undefined) {
    throw new Error(`Speech provider ${input.speech.id} does not support streaming transcription.`);
  }
  realtimeThrowIfAborted(input.signal);
  const batch = await input.speech.transcribe(realtimeSpeechTranscribeInput(input, input.audio));
  realtimeThrowIfAborted(input.signal);
  transcript = batch.text;
  await observe({
    kind: "transcript.final",
    timestampMs: nextTimestampMs(),
    source,
    text: transcript,
    final: true,
    metadata: realtimeSpeechSignalMetadata(input.metadata, {
      speechProviderId: input.speech.id,
      speechEventKind: "speech.transcription.completed",
      fallback: true
    })
  });
  return {
    observations,
    transcript,
    deltaCount,
    completed: true,
    ...(result !== undefined ? { result } : {})
  };
}

function realtimeSpeechTranscriptionSessionInput(
  input: RealtimeSpeechTranscriptionDriverInput
): Parameters<typeof createOmegaStreamingTranscriptionSession>[0] {
  return {
    speech: input.speech,
    ...(input.audio !== undefined ? { audio: input.audio } : {}),
    ...(input.audioStream !== undefined ? { audioStream: input.audioStream } : {}),
    ...(input.transcribe !== undefined ? { transcribe: input.transcribe } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {})
  };
}

export function createRealtimeMediaFrameFanout(options: RealtimeMediaFrameFanoutOptions): RealtimeMediaFrameFanout {
  const branchCount = Math.floor(options.branchCount);
  if (branchCount < 1) {
    throw new Error("Realtime media frame fanout requires at least one branch.");
  }
  const maxBufferedFramesPerBranch = Math.max(1, Math.floor(options.maxBufferedFramesPerBranch ?? 128));
  const iterator = realtimeSpeechActivityAsyncIterable(options.frames)[Symbol.asyncIterator]();
  const queues = Array.from({ length: branchCount }, () => [] as RealtimeRoomMediaFrame[]);
  const waiters = Array.from({ length: branchCount }, () => [] as Array<{
    readonly resolve: (result: IteratorResult<RealtimeRoomMediaFrame>) => void;
    readonly reject: (error: unknown) => void;
  }>);
  const active = Array.from({ length: branchCount }, () => true);
  const consumed = Array.from({ length: branchCount }, () => false);
  let activeCount = branchCount;
  let pulling: Promise<void> | undefined;
  let done = false;
  let failure: unknown;

  const fail = (error: unknown): void => {
    if (done) {
      return;
    }
    failure = error;
    done = true;
    for (const branchWaiters of waiters) {
      for (const waiter of branchWaiters.splice(0)) {
        waiter.reject(error);
      }
    }
  };

  const finish = (): void => {
    if (done) {
      return;
    }
    done = true;
    for (const branchWaiters of waiters) {
      for (const waiter of branchWaiters.splice(0)) {
        waiter.resolve({ done: true, value: undefined });
      }
    }
  };

  const cancel = (reason?: unknown): void => {
    if (done) {
      return;
    }
    const error = reason instanceof Error ? reason : new Error(typeof reason === "string" ? reason : "Realtime media frame fanout cancelled.");
    void iterator.return?.();
    fail(error);
  };

  const pull = async (): Promise<void> => {
    if (pulling !== undefined) {
      return pulling;
    }
    pulling = (async () => {
      try {
        realtimeThrowIfAborted(options.signal);
        const item = await iterator.next();
        realtimeThrowIfAborted(options.signal);
        if (item.done === true) {
          finish();
          return;
        }
        for (let index = 0; index < branchCount; index += 1) {
          if (!active[index]) {
            continue;
          }
          const waiter = waiters[index]?.shift();
          if (waiter !== undefined) {
            waiter.resolve({ done: false, value: item.value });
            continue;
          }
          const queue = queues[index];
          if (queue !== undefined) {
            if (queue.length >= maxBufferedFramesPerBranch) {
              throw new Error(`Realtime media frame fanout branch ${index} exceeded ${maxBufferedFramesPerBranch} buffered frames.`);
            }
            queue.push(item.value);
          }
        }
      } catch (error) {
        fail(error);
      } finally {
        pulling = undefined;
      }
    })();
    return pulling;
  };

  const next = async (branchIndex: number): Promise<IteratorResult<RealtimeRoomMediaFrame>> => {
    for (;;) {
      if (failure !== undefined) {
        throw failure;
      }
      const queued = queues[branchIndex]?.shift();
      if (queued !== undefined) {
        return { done: false, value: queued };
      }
      if (done || !active[branchIndex]) {
        return { done: true, value: undefined };
      }
      await pull();
    }
  };

  const closeBranch = async (branchIndex: number): Promise<IteratorResult<RealtimeRoomMediaFrame>> => {
    if (active[branchIndex]) {
      active[branchIndex] = false;
      queues[branchIndex]?.splice(0);
      for (const waiter of waiters[branchIndex]?.splice(0) ?? []) {
        waiter.resolve({ done: true, value: undefined });
      }
      activeCount -= 1;
      if (activeCount === 0) {
        void iterator.return?.();
        finish();
      }
    }
    return { done: true, value: undefined };
  };

  const branches = Array.from({ length: branchCount }, (_unused, branchIndex) => ({
    [Symbol.asyncIterator](): AsyncIterator<RealtimeRoomMediaFrame> {
      if (consumed[branchIndex]) {
        throw new Error(`Realtime media frame fanout branch ${branchIndex} can only be consumed once.`);
      }
      consumed[branchIndex] = true;
      return {
        next: () => next(branchIndex),
        return: () => closeBranch(branchIndex)
      };
    }
  }));

  return {
    branches,
    cancel
  };
}

export async function driveRealtimeMediaFrameSpeechInput(
  input: RealtimeMediaFrameSpeechInputDriverInput
): Promise<RealtimeMediaFrameSpeechInputDriverResult> {
  return driveRealtimeMediaFrameSpeechInputWithHooks(input);
}

export async function* streamRealtimeMediaFrameSpeechInput(
  input: RealtimeMediaFrameSpeechInputDriverInput
): AsyncIterable<RealtimeMediaFrameSpeechInputStreamEvent> {
  const events = new RealtimeMediaFrameSpeechInputEventQueue();
  const activitySource = input.activitySource ?? "speech-activity";
  const transcriptionSource = input.transcriptionSource ?? input.speech.id;
  yield {
    kind: "realtime.media_frame_speech_input.started",
    sessionId: input.session.sessionId,
    speechProviderId: input.speech.id,
    activitySource,
    transcriptionSource,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {})
  };
  const run = driveRealtimeMediaFrameSpeechInputWithHooks(
    {
      ...input,
      onActivityObservation: async (observation) => {
        events.push({
          kind: "realtime.media_frame_speech_input.activity_observation",
          observation
        });
        await input.onActivityObservation?.(observation);
      },
      onTranscriptionObservation: async (observation, state) => {
        events.push({
          kind: "realtime.media_frame_speech_input.transcription_observation",
          observation,
          transcript: state.transcript,
          deltaCount: state.deltaCount
        });
        await input.onTranscriptionObservation?.(observation, state);
      }
    },
    {
      onActivityStarted: () => {
        events.push({
          kind: "realtime.media_frame_speech_input.activity_started",
          source: activitySource
        });
      },
      onActivityCompleted: (result) => {
        events.push({
          kind: "realtime.media_frame_speech_input.activity_completed",
          result
        });
      },
      onTranscriptionStarted: () => {
        events.push({
          kind: "realtime.media_frame_speech_input.transcription_started",
          speechProviderId: input.speech.id,
          source: transcriptionSource
        });
      },
      onTranscriptionCompleted: (result) => {
        events.push({
          kind: "realtime.media_frame_speech_input.transcription_completed",
          result
        });
      }
    }
  ).then(
    (result) => ({ ok: true as const, result }),
    (error) => ({ ok: false as const, error })
  ).finally(() => {
    events.close();
  });

  for (;;) {
    const event = await events.next();
    if (event === undefined) {
      break;
    }
    yield event;
  }
  const completed = await run;
  for (const event of events.drain()) {
    yield event;
  }
  if (!completed.ok) {
    yield {
      kind: "realtime.media_frame_speech_input.failed",
      error: completed.error instanceof Error ? completed.error.message : String(completed.error)
    };
    throw completed.error;
  }
  yield {
    kind: "realtime.media_frame_speech_input.completed",
    result: completed.result
  };
}

interface RealtimeMediaFrameSpeechInputBranchHooks {
  readonly onActivityStarted?: () => Promise<void> | void;
  readonly onActivityCompleted?: (result: RealtimeSpeechActivityDriverResult) => Promise<void> | void;
  readonly onTranscriptionStarted?: () => Promise<void> | void;
  readonly onTranscriptionCompleted?: (result: RealtimeSpeechTranscriptionDriverResult) => Promise<void> | void;
}

async function driveRealtimeMediaFrameSpeechInputWithHooks(
  input: RealtimeMediaFrameSpeechInputDriverInput,
  hooks: RealtimeMediaFrameSpeechInputBranchHooks = {}
): Promise<RealtimeMediaFrameSpeechInputDriverResult> {
  const fanout = createRealtimeMediaFrameFanout({
    frames: input.frames,
    branchCount: 2,
    ...(input.maxBufferedFramesPerBranch !== undefined ? { maxBufferedFramesPerBranch: input.maxBufferedFramesPerBranch } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {})
  });
  try {
    const [activity, transcription] = await Promise.all([
      (async () => {
        await hooks.onActivityStarted?.();
        const result = await driveRealtimeSpeechActivity({
          session: input.session,
          frames: fanout.branches[0]!,
          ...(input.appendFrames !== undefined ? { appendFrames: input.appendFrames } : {}),
          ...(input.frameDetector !== undefined ? { frameDetector: input.frameDetector } : {}),
          ...(input.activitySource !== undefined ? { source: input.activitySource } : {}),
          ...(input.timestampMs !== undefined ? { timestampMs: input.timestampMs } : {}),
          ...(input.timestampStepMs !== undefined ? { timestampStepMs: input.timestampStepMs } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
          ...(input.onActivityObservation !== undefined ? { onObservation: input.onActivityObservation } : {})
        });
        await hooks.onActivityCompleted?.(result);
        return result;
      })(),
      (async () => {
        await hooks.onTranscriptionStarted?.();
        const result = await driveRealtimeSpeechTranscription({
          session: input.session,
          speech: input.speech,
          audioStream: realtimeAudioStreamFromMediaFrames({
            frames: fanout.branches[1]!,
            ...(input.decodeStringData !== undefined ? { decodeStringData: input.decodeStringData } : {}),
            ...(input.signal !== undefined ? { signal: input.signal } : {})
          }),
          ...(input.transcribe !== undefined ? { transcribe: input.transcribe } : {}),
          ...(input.transcriptionSource !== undefined ? { source: input.transcriptionSource } : {}),
          ...(input.timestampMs !== undefined ? { timestampMs: input.timestampMs } : {}),
          ...(input.timestampStepMs !== undefined ? { timestampStepMs: input.timestampStepMs } : {}),
          ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
          ...(input.onTranscriptionObservation !== undefined ? { onObservation: input.onTranscriptionObservation } : {})
        });
        await hooks.onTranscriptionCompleted?.(result);
        return result;
      })()
    ]);
    const result = transcription.result ?? activity.result;
    return {
      activity,
      transcription,
      transcript: transcription.transcript,
      completed: activity.completed && transcription.completed,
      ...(result !== undefined ? { result } : {})
    };
  } catch (error) {
    fanout.cancel(error);
    throw error;
  }
}

class RealtimeMediaFrameSpeechInputEventQueue {
  private readonly queued: RealtimeMediaFrameSpeechInputStreamEvent[] = [];
  private readonly waiters: Array<(event: RealtimeMediaFrameSpeechInputStreamEvent | undefined) => void> = [];
  private closed = false;

  push(event: RealtimeMediaFrameSpeechInputStreamEvent): void {
    if (this.closed) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter(event);
      return;
    }
    this.queued.push(event);
  }

  next(): Promise<RealtimeMediaFrameSpeechInputStreamEvent | undefined> {
    const event = this.queued.shift();
    if (event !== undefined) {
      return Promise.resolve(event);
    }
    if (this.closed) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  drain(): RealtimeMediaFrameSpeechInputStreamEvent[] {
    return this.queued.splice(0);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter(undefined);
    }
  }
}

export async function* realtimeAudioStreamFromMediaFrames(
  options: RealtimeAudioStreamFromMediaFramesOptions
): AsyncIterable<OmegaSpeechAudioInput> {
  const skipEmpty = options.skipEmpty ?? true;
  for await (const frame of realtimeSpeechActivityAsyncIterable(options.frames)) {
    realtimeThrowIfAborted(options.signal);
    if (frame.kind !== "audio") {
      continue;
    }
    const audio = realtimeAudioInputFromMediaFrame(frame, options.decodeStringData);
    if (audio === undefined) {
      if (skipEmpty) {
        continue;
      }
      throw new Error("Realtime audio frame requires binary data or decodable string data.");
    }
    yield audio;
  }
}

export async function driveRealtimeSpeechActivity(
  input: RealtimeSpeechActivityDriverInput
): Promise<RealtimeSpeechActivityDriverResult> {
  if (input.activityStream !== undefined && input.frames !== undefined) {
    throw new Error("Realtime speech activity driver accepts either activityStream or frames, not both.");
  }
  if (input.activityStream === undefined && input.frames === undefined) {
    throw new Error("Realtime speech activity driver requires activityStream or frames.");
  }

  const source = input.source ?? "speech-activity";
  const timestampStepMs = Math.max(1, Math.floor(input.timestampStepMs ?? 1));
  let timestampMs = input.timestampMs ?? 0;
  const observations: RealtimeTurnSignalObservation[] = [];
  let eventCount = 0;
  let frameCount = 0;
  let committedTurnCount = 0;
  let interruptedResponseCount = 0;
  let result: RealtimeTurnResult | undefined;

  const nextTimestampMs = (preferredTimestampMs: number | undefined, durationMs: number | undefined): number => {
    if (preferredTimestampMs !== undefined) {
      timestampMs = preferredTimestampMs + Math.max(1, Math.floor(durationMs ?? timestampStepMs));
      return preferredTimestampMs;
    }
    const value = timestampMs;
    timestampMs += Math.max(1, Math.floor(durationMs ?? timestampStepMs));
    return value;
  };

  const observe = async (
    activity: RealtimeSpeechActivityEvent,
    frame: RealtimeRoomMediaFrame | undefined
  ): Promise<void> => {
    realtimeThrowIfAborted(input.signal);
    const observation = await input.session.observeTurnSignal(realtimeSpeechActivitySignal(
      activity,
      source,
      nextTimestampMs(activity.timestampMs ?? frame?.timestampMs, activity.durationMs ?? frame?.durationMs),
      input.metadata,
      frame
    ));
    observations.push(observation);
    eventCount += 1;
    if (observation.result !== undefined) {
      result = observation.result;
      committedTurnCount += 1;
    }
    interruptedResponseCount += observation.evaluation.actions.filter((action) => action.kind === "interrupt_response").length;
    await input.onObservation?.(observation);
  };

  if (input.activityStream !== undefined) {
    for await (const activity of realtimeSpeechActivityAsyncIterable(input.activityStream)) {
      await observe(activity, undefined);
    }
  } else if (input.frames !== undefined) {
    const detector = input.frameDetector ?? realtimeSpeechActivityFromFrame;
    for await (const frame of realtimeSpeechActivityAsyncIterable(input.frames)) {
      realtimeThrowIfAborted(input.signal);
      frameCount += 1;
      if (input.appendFrames === true && (frame.data !== undefined || frame.url !== undefined)) {
        await input.session.appendInput(realtimeRoomMediaFramePart(frame, realtimeRoomMediaFrameMetadata(frame)), {
          source: "transport",
          metadata: realtimeSpeechActivityFrameAppendMetadata(input.metadata, frame)
        });
      }
      const activity = await detector(frame);
      if (activity !== undefined) {
        await observe(activity, frame);
      }
    }
  }

  return {
    observations,
    eventCount,
    frameCount,
    committedTurnCount,
    interruptedResponseCount,
    completed: true,
    ...(result !== undefined ? { result } : {})
  };
}

async function* realtimeSpeechActivityAsyncIterable<T>(value: AsyncIterable<T> | readonly T[]): AsyncIterable<T> {
  if (isRealtimeSpeechActivityAsyncIterable(value)) {
    yield* value;
    return;
  }
  for (const item of value) {
    yield item;
  }
}

function isRealtimeSpeechActivityAsyncIterable<T>(value: AsyncIterable<T> | readonly T[]): value is AsyncIterable<T> {
  return typeof (value as { readonly [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function";
}

function realtimeAudioInputFromMediaFrame(
  frame: RealtimeRoomMediaFrame,
  decodeStringData: RealtimeAudioStreamFromMediaFramesOptions["decodeStringData"] | undefined
): OmegaSpeechAudioInput | undefined {
  if (frame.data instanceof Uint8Array || frame.data instanceof ArrayBuffer) {
    return frame.data;
  }
  if (typeof frame.data === "string" && decodeStringData === "base64") {
    return base64DecodeBytes(frame.data);
  }
  return undefined;
}

function realtimeSpeechActivitySignal(
  activity: RealtimeSpeechActivityEvent,
  defaultSource: string,
  timestampMs: number,
  baseMetadata: JsonObject | undefined,
  frame: RealtimeRoomMediaFrame | undefined
): RealtimeTurnSignal {
  const metadata = realtimeSpeechActivityMetadata(baseMetadata, activity.metadata, frame);
  return {
    kind: activity.kind,
    timestampMs,
    source: activity.source ?? defaultSource,
    ...(activity.probability !== undefined ? { probability: activity.probability } : {}),
    ...(activity.audioLevel !== undefined ? { audioLevel: activity.audioLevel } : {}),
    ...(activity.durationMs !== undefined ? { durationMs: activity.durationMs } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function realtimeSpeechActivityFromFrame(frame: RealtimeRoomMediaFrame): RealtimeSpeechActivityEvent | undefined {
  if (frame.kind !== "audio") {
    return undefined;
  }
  const metadata = frame.metadata;
  const explicitKind = realtimeSpeechActivityKindFromUnknown(
    metadata?.activityKind ?? metadata?.speechActivityKind ?? metadata?.speechActivity
  );
  const audioLevel = realtimeSpeechActivityNumber(metadata, "audioLevel", "audio_level", "level", "rms");
  const probability = realtimeSpeechActivityNumber(
    metadata,
    "speechProbability",
    "speech_probability",
    "vadProbability",
    "probability"
  );
  const isSpeech = Boolean(metadata?.speech);
  const isSilence = Boolean(metadata?.silence);
  const kind = explicitKind ??
    (isSpeech ? "speech" : undefined) ??
    (isSilence ? "silence" : undefined) ??
    (audioLevel !== undefined || probability !== undefined ? "audio_level" : undefined);
  if (kind === undefined) {
    return undefined;
  }
  return {
    kind,
    ...(frame.timestampMs !== undefined ? { timestampMs: frame.timestampMs } : {}),
    ...(frame.durationMs !== undefined ? { durationMs: frame.durationMs } : {}),
    ...(probability !== undefined ? { probability } : {}),
    ...(audioLevel !== undefined ? { audioLevel } : {}),
    metadata: toJsonObject({
      media: realtimeRoomMediaFrameMetadata(frame),
      detector: "frame-metadata"
    })
  };
}

function realtimeSpeechActivityKindFromUnknown(value: unknown): RealtimeSpeechActivityEventKind | undefined {
  return value === "audio_level" || value === "speech" || value === "silence" || value === "interruption"
    ? value
    : undefined;
}

function realtimeSpeechActivityNumber(metadata: JsonObject | undefined, ...keys: string[]): number | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  for (const key of keys) {
    const value = numberFromUnknown(metadata[key]);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function realtimeSpeechActivityMetadata(
  base: JsonObject | undefined,
  activity: JsonObject | undefined,
  frame: RealtimeRoomMediaFrame | undefined
): JsonObject | undefined {
  if (base === undefined && activity === undefined && frame === undefined) {
    return undefined;
  }
  return toJsonObject({
    ...(base ?? {}),
    ...(activity ?? {}),
    ...(frame !== undefined ? { frame: realtimeRoomMediaFrameMetadata(frame) } : {})
  });
}

function realtimeSpeechActivityFrameAppendMetadata(
  base: JsonObject | undefined,
  frame: RealtimeRoomMediaFrame
): JsonObject {
  return toJsonObject({
    ...(base ?? {}),
    speechActivity: {
      frame: realtimeRoomMediaFrameMetadata(frame)
    }
  });
}

function realtimeThrowIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Realtime operation aborted.");
  }
}

function realtimeSpeechTranscribeInput(
  input: RealtimeSpeechTranscriptionDriverInput,
  audio: OmegaSpeechAudioInput
): OmegaSpeechTranscribeStreamInput & { readonly audio: OmegaSpeechAudioInput } {
  return {
    audio,
    ...(input.transcribe ?? {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {})
  };
}

function realtimeSpeechSignalMetadata(base: JsonObject | undefined, extra: JsonObject): JsonObject {
  return toJsonObject({
    ...(base ?? {}),
    ...extra
  });
}

export class RealtimeDataChannelBridge {
  readonly session: OmegaRealtimeSession;
  readonly eventStore: RealtimeEventStore;
  readonly outbox: RealtimeDataChannelOutgoingMessage[] = [];
  readonly channelId?: string;

  private readonly send: RealtimeDataChannelSend | undefined;
  private readonly onInterrupt: RealtimeInterruptPropagationHandler | undefined;
  private readonly turnResultToolResults: RealtimeTurnResultToolResults;

  constructor(options: RealtimeDataChannelBridgeOptions) {
    this.turnResultToolResults = options.turnResultToolResults ?? "summary";
    this.eventStore = options.eventStore ?? new InMemoryRealtimeEventSink();
    this.send = options.send;
    this.onInterrupt = options.onInterrupt;
    if (options.channelId !== undefined) {
      this.channelId = options.channelId;
    }
    this.session = new OmegaRealtimeSession({
      agent: options.agent,
      ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      ...(options.transport !== undefined ? { transport: options.transport } : {}),
      ...(options.dispatch !== undefined ? { dispatch: options.dispatch } : {}),
      ...(options.job !== undefined ? { job: options.job } : {}),
      ...(options.transportStats !== undefined ? { transportStats: options.transportStats } : {}),
      ...(options.transportStatsWindowSize !== undefined ? { transportStatsWindowSize: options.transportStatsWindowSize } : {}),
      ...(options.turnHandling !== undefined ? { turnHandling: options.turnHandling } : {}),
      ...(options.recordingMode !== undefined ? { recordingMode: options.recordingMode } : {}),
      eventSink: new RealtimeDataChannelEventSink(this.eventStore, async (event) => {
        await this.emit("realtime.event", {
          event,
          metadata: {
            eventKind: event.kind
          }
        });
      })
    });
  }

  async handle(command: RealtimeDataChannelCommand): Promise<RealtimeDataChannelOutgoingMessage[]> {
    const startIndex = this.outbox.length;
    const requestId = command.id;
    try {
      if (command.kind === "realtime.session.start") {
        await this.session.start();
        await this.ack(requestId, {
          status: this.session.status
        }, command.metadata);
      } else if (command.kind === "realtime.input.append") {
        const input = realtimeInputFromDataChannelCommand(command);
        const events = await this.session.appendInput(input, {
          source: realtimeAppendSource(command.source),
          ...(command.metadata !== undefined ? { metadata: command.metadata } : {})
        });
        await this.ack(requestId, {
          appendedEvents: events.length,
          pendingInputCount: this.session.pendingInput.length,
          status: this.session.status
        }, command.metadata);
      } else if (command.kind === "realtime.input.clear") {
        await this.session.clearInput(command.reason);
        await this.ack(requestId, {
          pendingInputCount: this.session.pendingInput.length,
          status: this.session.status
        }, command.metadata);
      } else if (command.kind === "realtime.turn.signal") {
        const observation = await this.session.observeTurnSignal(realtimeTurnSignalFromDataChannelCommand(command));
        await this.ack(requestId, {
          status: this.session.status,
          actionCount: observation.evaluation.actions.length,
          actions: observation.evaluation.actions.map(realtimeTurnSignalActionToJson),
          pendingInputCount: this.session.pendingInput.length,
          ...(observation.result !== undefined ? { committedTurnId: observation.result.turnId } : {})
        }, command.metadata);
        if (observation.result !== undefined) {
          await this.emit("realtime.turn.result", {
            ...(requestId !== undefined ? { requestId } : {}),
            result: realtimeTurnResultToJson(observation.result, this.turnResultToolResults),
            ...(command.metadata !== undefined ? { metadata: command.metadata } : {})
          });
        }
      } else if (command.kind === "realtime.transport.stats") {
        const event = await this.session.recordTransportStats(realtimeTransportStatsFromDataChannelCommand(command), {
          source: command.source ?? "transport",
          ...(command.metadata !== undefined ? { metadata: command.metadata } : {})
        });
        await this.ack(requestId, {
          eventId: event.id,
          status: this.session.status,
          transportStatsSampleCount: Array.isArray(event.data.transportStats) ? event.data.transportStats.length : 0,
          totalSamples: this.session.transportStatsTotalSamples
        }, command.metadata);
      } else if (command.kind === "realtime.turn.commit") {
        const result = await this.session.commitTurn({
          ...(command.metadata !== undefined ? { metadata: command.metadata } : {})
        });
        await this.emit("realtime.turn.result", {
          ...(requestId !== undefined ? { requestId } : {}),
          result: realtimeTurnResultToJson(result, this.turnResultToolResults),
          ...(command.metadata !== undefined ? { metadata: command.metadata } : {})
        });
      } else if (command.kind === "realtime.response.interrupt") {
        const interruptOptions: RealtimeInterruptOptions = {
          source: realtimeInterruptSource(command.source),
          ...(command.reason !== undefined ? { reason: command.reason } : {}),
          ...(command.probability !== undefined ? { probability: command.probability } : {}),
          ...(command.atOffsetMs !== undefined ? { atOffsetMs: command.atOffsetMs } : {}),
          ...(command.metadata !== undefined ? { metadata: command.metadata } : {})
        };
        const event = await this.session.interrupt(interruptOptions);
        await this.onInterrupt?.(event, interruptOptions);
        await this.ack(requestId, {
          eventId: event.id,
          status: this.session.status
        }, command.metadata);
      } else if (command.kind === "realtime.replay.get") {
        await this.emit("realtime.replay.result", {
          ...(requestId !== undefined ? { requestId } : {}),
          result: {
            replay: toJsonObject(buildRealtimeReplay(await this.eventStore.list(this.session.sessionId), this.session.sessionId))
          },
          ...(command.metadata !== undefined ? { metadata: command.metadata } : {})
        });
      } else if (command.kind === "realtime.session.close") {
        await this.session.close(command.reason);
        await this.ack(requestId, {
          status: this.session.status
        }, command.metadata);
      } else {
        await this.error(requestId, "unsupported_realtime_command", `Unsupported realtime data-channel command: ${(command as { readonly kind?: string }).kind ?? "unknown"}`, command.metadata);
      }
    } catch (error) {
      await this.error(requestId, "realtime_command_failed", error instanceof Error ? error.message : String(error), command.metadata);
    }
    return this.outbox.slice(startIndex);
  }

  async emitCommandError(
    requestId: string | undefined,
    code: string,
    message: string,
    metadata?: JsonObject
  ): Promise<RealtimeDataChannelOutgoingMessage[]> {
    const startIndex = this.outbox.length;
    await this.error(requestId, code, message, metadata);
    return this.outbox.slice(startIndex);
  }

  async replay(): Promise<RealtimeReplay> {
    return buildRealtimeReplay(await this.eventStore.list(this.session.sessionId), this.session.sessionId);
  }

  private async ack(requestId: string | undefined, result: JsonObject, metadata: JsonObject | undefined): Promise<void> {
    await this.emit("realtime.command.ack", {
      ...(requestId !== undefined ? { requestId } : {}),
      result,
      ...(metadata !== undefined ? { metadata } : {})
    });
  }

  private async error(requestId: string | undefined, code: string, message: string, metadata: JsonObject | undefined): Promise<void> {
    await this.emit("realtime.command.error", {
      ...(requestId !== undefined ? { requestId } : {}),
      error: { code, message },
      ...(metadata !== undefined ? { metadata } : {})
    });
  }

  private async emit(
    kind: RealtimeDataChannelOutgoingKind,
    payload: {
      readonly requestId?: string;
      readonly event?: RealtimeEvent;
      readonly result?: JsonObject;
      readonly error?: JsonObject;
      readonly metadata?: JsonObject;
    } = {}
  ): Promise<RealtimeDataChannelOutgoingMessage> {
    const message: RealtimeDataChannelOutgoingMessage = {
      id: createId("rt_msg"),
      kind,
      sessionId: this.session.sessionId,
      timestamp: nowIso(),
      ...(payload.requestId !== undefined ? { requestId: payload.requestId } : {}),
      ...(this.channelId !== undefined ? { channelId: this.channelId } : {}),
      ...(payload.event !== undefined ? { event: payload.event } : {}),
      ...(payload.result !== undefined ? { result: payload.result } : {}),
      ...(payload.error !== undefined ? { error: payload.error } : {}),
      ...(payload.metadata !== undefined ? { metadata: payload.metadata } : {})
    };
    this.outbox.push(message);
    await this.send?.(message);
    return message;
  }
}

export function createRealtimeDataChannelBridge(options: RealtimeDataChannelBridgeOptions): RealtimeDataChannelBridge {
  return new RealtimeDataChannelBridge(options);
}

export class RealtimeRoomDataChannelAdapter {
  readonly bridge: RealtimeDataChannelBridge;
  readonly room: RealtimeRoomLike;
  readonly topic: string | undefined;
  readonly incomingEventName: string;

  private readonly publishOptions: RealtimeRoomDataChannelPublishOptions;
  private readonly interruptSinks = new Set<RealtimeTransportInterruptSink>();
  private readonly allowedParticipantIdentities: ReadonlySet<string> | undefined;
  private readonly authorizeParticipant: RealtimeRoomParticipantAuthorizer | undefined;
  private readonly allowAnyParticipant: boolean;
  // Who `authorizeParticipant` admitted on their latest data: with a check, replies go to them.
  private readonly admittedIdentities = new Set<string>();
  private readonly listener: (...args: unknown[]) => Promise<RealtimeDataChannelOutgoingMessage[]>;
  private attached = false;

  constructor(options: RealtimeRoomDataChannelAdapterOptions) {
    this.room = options.room;
    this.topic = options.topic;
    this.incomingEventName = options.incomingEventName ?? "dataReceived";
    this.publishOptions = options.publishOptions ?? {};
    assertRealtimeRoomParticipantPolicy(options);
    this.allowedParticipantIdentities = options.allowedParticipantIdentities !== undefined
      ? new Set(options.allowedParticipantIdentities)
      : undefined;
    this.authorizeParticipant = options.authorizeParticipant;
    this.allowAnyParticipant = options.allowAnyParticipant === true;
    this.listener = async (payload, participant, kind, topic) => {
      const context: { participant?: RealtimeRoomParticipantLike; kind?: string; topic?: string } = {};
      const parsedParticipant = realtimeRoomParticipantFromUnknown(participant);
      const parsedKind = stringFromUnknown(kind);
      const parsedTopic = stringFromUnknown(topic);
      if (parsedParticipant !== undefined) {
        context.participant = parsedParticipant;
      }
      if (parsedKind !== undefined) {
        context.kind = parsedKind;
      }
      if (parsedTopic !== undefined) {
        context.topic = parsedTopic;
      }
      return this.handleData(realtimeWireDataFromUnknown(payload), context);
    };
    this.bridge = new RealtimeDataChannelBridge({
      agent: options.agent,
      ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
      ...(options.userId !== undefined ? { userId: options.userId } : {}),
      ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      ...(options.dispatch !== undefined ? { dispatch: options.dispatch } : {}),
      ...(options.job !== undefined ? { job: options.job } : {}),
      ...(options.transportStats !== undefined ? { transportStats: options.transportStats } : {}),
      ...(options.transportStatsWindowSize !== undefined ? { transportStatsWindowSize: options.transportStatsWindowSize } : {}),
      turnResultToolResults: options.turnResultToolResults ?? (options.allowAnyParticipant === true && options.publishOptions?.destinationIdentities === undefined ? "none" : "summary"),
      transport: options.transport ?? createRealtimeRoomTransportDescriptor(),
      ...(options.turnHandling !== undefined ? { turnHandling: options.turnHandling } : {}),
      ...(options.recordingMode !== undefined ? { recordingMode: options.recordingMode } : {}),
      ...(options.eventStore !== undefined ? { eventStore: options.eventStore } : {}),
      onInterrupt: async (event, interruptOptions) => {
        await this.propagateInterrupt(event, interruptOptions);
        await options.onInterrupt?.(event, interruptOptions);
      },
      channelId: options.channelId ?? options.topic ?? "room.data",
      send: async (message) => {
        await this.publish(message);
        await options.send?.(message);
      }
    });
  }

  start(): this {
    if (!this.attached) {
      this.room.on?.(this.incomingEventName, this.listener);
      this.attached = true;
    }
    return this;
  }

  stop(): this {
    if (this.attached) {
      this.room.off?.(this.incomingEventName, this.listener);
      this.attached = false;
    }
    return this;
  }

  async handleData(
    payload: RealtimeWireData,
    context: RealtimeRoomDataReceivedContext = {}
  ): Promise<RealtimeDataChannelOutgoingMessage[]> {
    if (this.topic !== undefined && context.topic !== undefined && context.topic !== this.topic) {
      return [];
    }
    if (!(await this.participantMayDrive(context))) {
      return [];
    }

    try {
      const command = decodeRealtimeDataChannelCommand(payload);
      return this.bridge.handle({
        ...command,
        source: command.source ?? "transport",
        metadata: mergeRealtimeCommandMetadata(command.metadata, realtimeRoomCommandMetadata(this.topic, context))
      });
    } catch (error) {
      return this.bridge.emitCommandError(
        realtimeRequestIdFromWireData(payload),
        "invalid_realtime_data_channel_command",
        error instanceof Error ? error.message : String(error),
        realtimeRoomCommandMetadata(this.topic, context)
      );
    }
  }

  private async participantMayDrive(context: RealtimeRoomDataReceivedContext): Promise<boolean> {
    const identity = context.participant?.identity ?? context.participantIdentity;
    if (this.allowedParticipantIdentities !== undefined) {
      if (identity === undefined || !this.allowedParticipantIdentities.has(identity)) {
        return false;
      }
    }
    if (this.authorizeParticipant === undefined) {
      // The list admitted the sender; with no list the constructor required an open room.
      return this.allowedParticipantIdentities !== undefined || this.allowAnyParticipant;
    }
    let admitted: boolean;
    try {
      admitted = (await this.authorizeParticipant(context)) === true;
    } catch {
      // A check that fails (a lookup that throws) rejects the sender: drop the data, never reject the room listener.
      admitted = false;
    }
    if (identity !== undefined) {
      if (admitted) {
        this.admittedIdentities.add(identity);
      } else {
        this.admittedIdentities.delete(identity);
      }
    }
    return admitted;
  }

  /**
   * Whether the session may hear this media frame. The list and the check that decide who may send commands also
   * decide whose audio and video it hears: a frame that names a participant the adapter does not admit is dropped,
   * and a dropped frame never commits a turn. A frame that names no participant was built by your own code (a
   * participant in the room cannot produce one), so it is heard. Media never adds anyone to, or removes anyone from,
   * the participants who receive replies.
   */
  private async participantMayBeHeard(frame: RealtimeRoomMediaFrame): Promise<boolean> {
    if (this.allowAnyParticipant) {
      return true;
    }
    const identities = new Set<string>();
    for (const identity of [frame.participantIdentity, frame.track?.participantIdentity, frame.participant?.identity]) {
      if (identity !== undefined) {
        identities.add(identity);
      }
    }
    for (const identity of identities) {
      if (this.allowedParticipantIdentities !== undefined && !this.allowedParticipantIdentities.has(identity)) {
        return false;
      }
    }
    if (this.authorizeParticipant === undefined) {
      return true;
    }
    for (const identity of identities) {
      const sid = frame.participantSid ?? frame.track?.participantSid ?? frame.participant?.sid;
      let admitted: boolean;
      try {
        admitted = (await this.authorizeParticipant({
          ...realtimeRoomMediaFrameContext(frame),
          participant: frame.participant ?? { identity, ...(sid !== undefined ? { sid } : {}) },
          participantIdentity: identity
        })) === true;
      } catch {
        admitted = false; // a check that throws drops the frame, as it drops data
      }
      if (!admitted) {
        return false;
      }
    }
    return true;
  }

  async appendMediaFrame(
    frame: RealtimeRoomMediaFrame,
    options: RealtimeRoomMediaAppendOptions = {}
  ): Promise<RealtimeEvent[]> {
    if (!(await this.participantMayBeHeard(frame))) {
      return [];
    }
    return this.appendHeardMediaFrame(frame, options);
  }

  private async appendHeardMediaFrame(
    frame: RealtimeRoomMediaFrame,
    options: RealtimeRoomMediaAppendOptions
  ): Promise<RealtimeEvent[]> {
    const context = realtimeRoomMediaFrameContext(frame);
    const media = realtimeRoomMediaFrameMetadata(frame);
    const metadata = toJsonObject({
      ...(options.metadata ?? {}),
      transport: realtimeRoomCommandMetadata(this.topic, context),
      media
    });
    return this.bridge.session.appendInput(realtimeRoomMediaFramePart(frame, media), {
      source: options.source ?? "transport",
      metadata
    });
  }

  async commitMediaTurn(metadata: JsonObject = {}): Promise<RealtimeDataChannelOutgoingMessage[]> {
    return this.bridge.handle({
      id: createId("rt_media_commit"),
      kind: "realtime.turn.commit",
      metadata: mergeRealtimeCommandMetadata(metadata, realtimeRoomCommandMetadata(this.topic, {}))
    });
  }

  addInterruptSink(sink: RealtimeTransportInterruptSink): () => void {
    this.interruptSinks.add(sink);
    return () => {
      this.interruptSinks.delete(sink);
    };
  }

  async propagateInterrupt(event: RealtimeEvent, options: RealtimeInterruptOptions): Promise<readonly string[]> {
    const propagatedSinkIds: string[] = [];
    for (const sink of this.interruptSinks) {
      await sink.interrupt(event, options);
      if (sink.id !== undefined) {
        propagatedSinkIds.push(sink.id);
      }
    }
    return propagatedSinkIds;
  }

  subscribeMediaTrack(options: RealtimeRoomMediaTrackSubscriptionOptions): RealtimeRoomMediaTrackSubscription {
    const frameEventName = options.frameEventName ?? "frame";
    const endedEventName = options.endedEventName ?? "ended";
    const kind = options.kind ?? options.track.kind;
    if (kind !== "audio" && kind !== "video") {
      throw new Error("Realtime media-track subscription requires an audio or video kind.");
    }
    const participantIdentity = options.participantIdentity ?? options.participant?.identity ?? options.track.participantIdentity;
    const participantSid = options.participantSid ?? options.participant?.sid ?? options.track.participantSid;
    const frameListener = async (...args: unknown[]) => {
      const frame = realtimeRoomMediaFrameFromTrackEvent(args, options, kind);
      if (!(await this.participantMayBeHeard(frame))) {
        return;
      }
      await this.appendHeardMediaFrame(frame, {
        source: options.source ?? "transport",
        ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
      });
      if (options.commitOnFinalFrame === true && frame.final === true) {
        await this.commitMediaTurn(toJsonObject({
          ...(options.commitMetadata ?? {}),
          mediaTrack: realtimeRoomMediaTrackMetadata(options.track),
          participant: realtimeRoomMediaParticipantMetadata(frame)
        }));
      }
    };
    const endedListener = async (...args: unknown[]) => {
      if (options.commitOnFinalFrame !== true) {
        return;
      }
      const frame = realtimeRoomMediaFrameFromTrackEvent(args, options, kind, true);
      if (!(await this.participantMayBeHeard(frame))) {
        return;
      }
      if (frame.data !== undefined || frame.url !== undefined) {
        await this.appendHeardMediaFrame(frame, {
          source: options.source ?? "transport",
          ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
        });
      }
      await this.commitMediaTurn(toJsonObject({
        ...(options.commitMetadata ?? {}),
        mediaTrack: realtimeRoomMediaTrackMetadata(options.track),
        participant: realtimeRoomMediaParticipantMetadata(frame),
        ended: true
      }));
    };
    const detachFrame = attachRealtimeListener(options.track, frameEventName, frameListener);
    const detachEnded = attachRealtimeListener(options.track, endedEventName, endedListener);
    return realtimeMediaSubscriptionRecord({
      kind,
      track: options.track,
      ...(participantIdentity !== undefined ? { participantIdentity } : {}),
      stop: () => {
        detachFrame();
        detachEnded();
      }
    });
  }

  subscribeMediaFrameSource(
    options: RealtimeRoomMediaFrameSourceSubscriptionOptions
  ): RealtimeRoomMediaFrameSourceSubscription {
    const iterator = realtimeMediaFrameSourceIterator(options.frames);
    let stopped = false;
    const participantIdentity = options.participantIdentity ?? options.participant?.identity ?? options.track?.participantIdentity;
    const closed = (async () => {
      try {
        while (!stopped) {
          const item = await iterator.next();
          if (item.done === true) {
            break;
          }
          const frame = realtimeRoomMediaFrameFromSourceItem(item.value, options);
          if (!(await this.participantMayBeHeard(frame))) {
            continue;
          }
          await this.appendHeardMediaFrame(frame, {
            source: options.source ?? "transport",
            ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
          });
          if (options.commitOnFinalFrame === true && frame.final === true) {
            await this.commitMediaTurn(toJsonObject({
              ...(options.commitMetadata ?? {}),
              mediaTrack: realtimeRoomMediaTrackMetadata(frame.track),
              participant: realtimeRoomMediaParticipantMetadata(frame)
            }));
          }
        }
        if (!stopped && options.commitOnEnd === true && this.bridge.session.pendingInput.length > 0) {
          await this.commitMediaTurn(toJsonObject({
            ...(options.commitMetadata ?? {}),
            mediaTrack: realtimeRoomMediaTrackMetadata(options.track),
            participant: realtimeRoomMediaParticipantMetadata({
              kind: options.kind,
              ...(options.track !== undefined ? { track: options.track } : {}),
              ...(options.participant !== undefined ? { participant: options.participant } : {}),
              ...(options.participantIdentity !== undefined ? { participantIdentity: options.participantIdentity } : {}),
              ...(options.participantSid !== undefined ? { participantSid: options.participantSid } : {})
            }),
            ended: true
          }));
        }
      } finally {
        if (stopped) {
          await iterator.return?.();
        }
      }
    })();
    return realtimeMediaSubscriptionRecord({
      kind: options.kind,
      ...(options.track !== undefined ? { track: options.track } : {}),
      ...(participantIdentity !== undefined ? { participantIdentity } : {}),
      stop: () => {
        stopped = true;
        void iterator.return?.();
      },
      closed
    });
  }

  private async publish(message: RealtimeDataChannelOutgoingMessage): Promise<void> {
    const destinations = this.replyDestinations();
    if (destinations !== undefined && destinations.length === 0) {
      // No one may receive it, and LiveKit sends an empty destination list to the whole room: publish nothing.
      return;
    }
    await this.room.localParticipant.publishData(
      encodeRealtimeDataChannelOutgoingMessage(message),
      realtimeRoomPublishOptions(this.topic, this.publishOptions, destinations)
    );
  }

  /** The named destinations, else the participants the policy admits; `undefined` is the whole (open) room. */
  private replyDestinations(): readonly string[] | undefined {
    if (this.publishOptions.destinationIdentities !== undefined) {
      return this.publishOptions.destinationIdentities;
    }
    if (this.authorizeParticipant !== undefined) {
      return [...this.admittedIdentities];
    }
    if (this.allowedParticipantIdentities !== undefined) {
      return [...this.allowedParticipantIdentities];
    }
    return undefined;
  }
}

/** Throws unless the options say who may drive the session, in one way only, with a list of identities. */
function assertRealtimeRoomParticipantPolicy(options: RealtimeRoomDataChannelAdapterOptions): void {
  const list = options.allowedParticipantIdentities;
  const check = options.authorizeParticipant;
  if (list !== undefined && (!Array.isArray(list) || Array.from(list).some((identity) => typeof identity !== "string"))) {
    throw new TypeError("Realtime room adapter: allowedParticipantIdentities must be a list of participant identities.");
  }
  if (check !== undefined && typeof check !== "function") {
    throw new TypeError("Realtime room adapter: authorizeParticipant must be a function.");
  }
  if (options.allowAnyParticipant === true) {
    if (list !== undefined || check !== undefined) {
      throw new TypeError(
        "Realtime room adapter: allowAnyParticipant opens the room to every participant, so it cannot be combined with allowedParticipantIdentities or authorizeParticipant."
      );
    }
    return;
  }
  if (list === undefined && check === undefined) {
    throw new TypeError(
      "Realtime room adapter: name who may drive the session. Set allowedParticipantIdentities to the session's owner (or every participant who may drive it), " +
        "authorizeParticipant to check each sender, or allowAnyParticipant: true to let any participant in the room drive it and receive its replies."
    );
  }
}

export function createRealtimeRoomDataChannelAdapter(
  options: RealtimeRoomDataChannelAdapterOptions
): RealtimeRoomDataChannelAdapter {
  return new RealtimeRoomDataChannelAdapter(options);
}

export class RealtimeTransportBinding {
  readonly adapter: RealtimeRoomDataChannelAdapter;
  readonly mediaSources: readonly RealtimeTransportMediaSource[];
  readonly statsPollers: readonly RealtimeTransportStatsPoller[];
  readonly interruptSinks: readonly RealtimeTransportInterruptSink[];
  readonly metadata?: JsonObject;
  readonly mediaSubscriptions: (RealtimeRoomMediaTrackSubscription | RealtimeRoomMediaFrameSourceSubscription)[] = [];

  private readonly detachInterruptSinks: (() => void)[] = [];
  private mediaStarted = false;

  constructor(options: RealtimeTransportBindingOptions) {
    this.adapter = options.adapter;
    this.mediaSources = [...(options.media ?? [])];
    this.statsPollers = [...(options.statsPollers ?? [])];
    this.interruptSinks = [...(options.interruptSinks ?? [])];
    if (options.metadata !== undefined) {
      this.metadata = options.metadata;
    }
    for (const sink of this.interruptSinks) {
      this.detachInterruptSinks.push(this.adapter.addInterruptSink(sink));
    }
    if (options.autoStartMedia !== false) {
      this.startMedia();
    }
  }

  startMedia(): readonly (RealtimeRoomMediaTrackSubscription | RealtimeRoomMediaFrameSourceSubscription)[] {
    if (this.mediaStarted) {
      return this.mediaSubscriptions;
    }
    this.mediaStarted = true;
    for (const source of this.mediaSources) {
      this.mediaSubscriptions.push(bindRealtimeTransportMediaSource(this.adapter, source));
    }
    return this.mediaSubscriptions;
  }

  async pollTransportStats(): Promise<readonly RealtimeTransportStatsPollResult[]> {
    const results: RealtimeTransportStatsPollResult[] = [];
    for (const poller of this.statsPollers) {
      const sampled = await poller.sample({
        adapter: this.adapter,
        session: this.adapter.bridge.session
      });
      const snapshots = realtimeTransportStatsSnapshotsFromSample(sampled);
      if (!snapshots.length) {
        results.push({
          ...(poller.id !== undefined ? { pollerId: poller.id } : {}),
          sampleCount: 0,
          skipped: true
        });
        continue;
      }
      const metadata = mergeRealtimeOptionalMetadata(this.metadata, poller.metadata);
      const transportStats = realtimeTransportStatsSnapshotsWithMetadata(snapshots, metadata);
      const event = await this.adapter.bridge.session.recordTransportStats(transportStats, {
        source: poller.source ?? poller.id ?? "transport",
        ...(metadata !== undefined ? { metadata } : {})
      });
      results.push({
        ...(poller.id !== undefined ? { pollerId: poller.id } : {}),
        event,
        sampleCount: snapshots.length,
        skipped: false
      });
    }
    return results;
  }

  async interrupt(options: RealtimeInterruptOptions | string = {}): Promise<RealtimeTransportInterruptResult> {
    const interruptOptions = typeof options === "string"
      ? { reason: options, source: "transport" as const }
      : {
          ...options,
          source: options.source ?? "transport"
        };
    const event = await this.adapter.bridge.session.interrupt(interruptOptions);
    const propagatedSinkIds = await this.adapter.propagateInterrupt(event, interruptOptions);
    return { event, propagatedSinkIds };
  }

  stop(): void {
    for (const subscription of this.mediaSubscriptions) {
      subscription.stop();
    }
    this.mediaSubscriptions.length = 0;
    this.mediaStarted = false;
    for (const detach of this.detachInterruptSinks.splice(0)) {
      detach();
    }
  }
}

export function createRealtimeTransportBinding(options: RealtimeTransportBindingOptions): RealtimeTransportBinding {
  return new RealtimeTransportBinding(options);
}

export function createRealtimeTransportBindingFromAdapterObjects(
  options: RealtimeTransportAdapterObjectBindingOptions
): RealtimeTransportBinding {
  const bindingMetadata = realtimeTransportAdapterObjectMetadata(options.metadata, options.peer, options.call);
  const media: RealtimeTransportMediaSource[] = [
    ...(options.tracks ?? []).map((source) =>
      realtimeTransportTrackSourceFromAdapterObject(source, options.peer, options.call, options.metadata)
    ),
    ...(options.frameSources ?? []).map((source) =>
      realtimeTransportFrameSourceFromAdapterObject(source, options.peer, options.call, options.metadata)
    )
  ];
  const statsPollers = (options.statsPollers ?? []).map((poller) =>
    realtimeTransportStatsPollerFromAdapterObject(poller, options.peer, options.call)
  );
  const interruptSinks = (options.interruptControllers ?? []).map((controller) =>
    realtimeTransportInterruptSinkFromAdapterObject(controller, options.peer, options.call)
  );
  return createRealtimeTransportBinding({
    adapter: options.adapter,
    media,
    statsPollers,
    interruptSinks,
    ...(bindingMetadata !== undefined ? { metadata: bindingMetadata } : {}),
    ...(options.autoStartMedia !== undefined ? { autoStartMedia: options.autoStartMedia } : {})
  });
}

export function encodeRealtimeDataChannelCommand(command: RealtimeDataChannelCommand): Uint8Array {
  return encodeRealtimeWireJson({
    type: "omega.realtime.command",
    command: toJsonObject(command)
  });
}

export function encodeRealtimeDataChannelOutgoingMessage(message: RealtimeDataChannelOutgoingMessage): Uint8Array {
  return encodeRealtimeWireJson({
    type: "omega.realtime.message",
    message: toJsonObject(message)
  });
}

export function decodeRealtimeDataChannelCommand(payload: RealtimeWireData): RealtimeDataChannelCommand {
  const value = parseRealtimeWireJson(payload);
  const command = objectFromUnknown(value.command) ?? objectFromUnknown(value);
  if (command === undefined) {
    throw new Error("Realtime data-channel payload must be a command object.");
  }
  const kind = stringFromUnknown(command.kind);
  if (!isRealtimeDataChannelCommandKind(kind)) {
    throw new Error(`Unsupported realtime data-channel command kind: ${kind ?? "unknown"}.`);
  }
  return command as unknown as RealtimeDataChannelCommand;
}

export function decodeRealtimeDataChannelOutgoingMessage(payload: RealtimeWireData): RealtimeDataChannelOutgoingMessage {
  const value = parseRealtimeWireJson(payload);
  const message = objectFromUnknown(value.message) ?? objectFromUnknown(value);
  if (message === undefined) {
    throw new Error("Realtime data-channel payload must be an outgoing message object.");
  }
  const kind = stringFromUnknown(message.kind);
  if (!isRealtimeDataChannelOutgoingKind(kind)) {
    throw new Error(`Unsupported realtime data-channel outgoing message kind: ${kind ?? "unknown"}.`);
  }
  return message as unknown as RealtimeDataChannelOutgoingMessage;
}

/**
 * @param text - The text.
 * @param metadata - Optional metadata.
 * @returns A text content part.
 */
export function textPart(text: string, metadata?: JsonObject): ContentPart {
  return {
    type: "text",
    text,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

export function mediaPart(
  type: BinaryContentPartType,
  options: BinaryContentPartOptions
): ContentPart {
  return {
    type,
    ...(options.data !== undefined ? { data: options.data } : {}),
    ...(options.url !== undefined ? { url: options.url } : {}),
    ...(options.mimeType !== undefined ? { mimeType: options.mimeType } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };
}

/**
 * @param input - A URL, or the image's data, URL and MIME type.
 * @param metadata - Metadata, used only when `input` is a URL string.
 * @returns An image content part.
 */
export function imagePart(input: string | BinaryContentPartOptions, metadata?: JsonObject): ContentPart {
  return mediaPart("image", binaryContentPartOptions(input, metadata));
}

/**
 * @param input - A URL, or the audio's data, URL and MIME type.
 * @param metadata - Metadata, used only when `input` is a URL string.
 * @returns An audio content part.
 */
export function audioPart(input: string | BinaryContentPartOptions, metadata?: JsonObject): ContentPart {
  return mediaPart("audio", binaryContentPartOptions(input, metadata));
}

/**
 * @param input - A URL, or the video's data, URL and MIME type.
 * @param metadata - Metadata, used only when `input` is a URL string.
 * @returns A video content part.
 */
export function videoPart(input: string | BinaryContentPartOptions, metadata?: JsonObject): ContentPart {
  return mediaPart("video", binaryContentPartOptions(input, metadata));
}

/**
 * @param input - A URL, or the file's data, URL and MIME type.
 * @param metadata - Metadata, used only when `input` is a URL string.
 * @returns A file content part.
 */
export function filePart(input: string | BinaryContentPartOptions, metadata?: JsonObject): ContentPart {
  return mediaPart("file", binaryContentPartOptions(input, metadata));
}

/**
 * @param name - The event name.
 * @param payload - The event payload.
 * @param metadata - Optional metadata.
 * @returns An event content part.
 */
export function eventPart(name: string, payload: JsonObject, metadata?: JsonObject): ContentPart {
  return {
    type: "event",
    name,
    payload,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

/**
 * Flattens strings, parts and lists of parts into one list of content parts; each string becomes a text
 * part.
 *
 * @param parts - The inputs.
 * @returns The parts.
 */
export function contentParts(...parts: ContentPartInput[]): ContentPart[] {
  return parts.flatMap((part) => {
    if (typeof part === "string") {
      return [textPart(part)];
    }
    if (Array.isArray(part)) {
      return [...part];
    }
    return [part];
  });
}

function binaryContentPartOptions(input: string | BinaryContentPartOptions, metadata?: JsonObject): BinaryContentPartOptions {
  if (typeof input === "string") {
    return {
      url: input,
      ...(metadata !== undefined ? { metadata } : {})
    };
  }
  return input;
}

export function createRealtimeRoomTransportDescriptor(
  options: {
    readonly id?: string;
    readonly requiredEnv?: readonly string[];
    readonly metadata?: JsonObject;
  } = {}
): RealtimeTransportDescriptor {
  return {
    id: options.id ?? "realtime.room",
    name: "Realtime room transport",
    provider: "omega-room",
    runtimes: ["browser", "mobile", "server", "telephony", "embedded"],
    protocols: ["webrtc", "sip", "pstn", "rtp", "data-channel", "websocket"],
    capabilities: {
      audio: true,
      video: true,
      text: true,
      data: true,
      duplex: true,
      browserClient: true,
      serverWorkers: true,
      telephony: true,
      recording: true,
      ingress: true,
      egress: true,
      handoff: true,
      interruptionSignals: true
    },
    requiredEnv: [...(options.requiredEnv ?? [
      "OMEGA_REALTIME_ROOM_URL",
      "OMEGA_REALTIME_ROOM_API_KEY",
      "OMEGA_REALTIME_ROOM_API_SECRET"
    ])],
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };
}

export function createBrowserWebRtcRealtimeTransportDescriptor(
  options: {
    readonly id?: string;
    readonly provider?: string;
    readonly metadata?: JsonObject;
  } = {}
): RealtimeTransportDescriptor {
  return {
    id: options.id ?? "realtime.browser-webrtc",
    name: "Browser WebRTC realtime transport",
    provider: options.provider ?? "webrtc",
    runtimes: ["browser", "mobile"],
    protocols: ["webrtc", "data-channel"],
    capabilities: {
      audio: true,
      video: true,
      text: true,
      data: true,
      duplex: true,
      browserClient: true,
      serverWorkers: false,
      telephony: false,
      recording: false,
      ingress: false,
      egress: false,
      handoff: false,
      interruptionSignals: true
    },
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  };
}

export async function createBrowserRealtimeMediaTrackSource(
  options: BrowserRealtimeMediaTrackSourceOptions
): Promise<BrowserRealtimeMediaTrackSource> {
  const kind = realtimeRoomMediaKindFromUnknown(options.track.kind);
  if (kind === undefined) {
    throw new Error(`Browser realtime media track must be audio or video, received ${options.track.kind || "unknown"}.`);
  }
  const track = browserRealtimeOmegaTrack(options.track, kind, options);
  const rawSource = await browserRealtimeMediaRawSource(options);
  const frames = browserRealtimeMediaFrameSource(rawSource, {
    browserTrack: options.track,
    omegaTrack: track,
    kind,
    ...(options.participantIdentity !== undefined ? { participantIdentity: options.participantIdentity } : {}),
    ...(options.participantSid !== undefined ? { participantSid: options.participantSid } : {}),
    ...(options.frameMetadata !== undefined ? { frameMetadata: options.frameMetadata } : {}),
    ...(options.mapFrame !== undefined ? { mapFrame: options.mapFrame } : {}),
    closeRawFrames: options.closeRawFrames ?? true,
    skipUnmappedFrames: options.skipUnmappedFrames ?? false
  });
  return {
    kind,
    browserTrack: options.track,
    track,
    frames,
    stop: () => {
      options.track.stop?.();
    }
  };
}

export async function createBrowserRealtimeMediaCapture(
  options: BrowserRealtimeMediaCaptureOptions = {}
): Promise<BrowserRealtimeMediaCapture> {
  const mediaDevices = options.mediaDevices ?? browserRealtimeMediaDevicesFromGlobal();
  const constraints = options.constraints ?? browserRealtimeDefaultConstraints(options.displayMedia === true);
  const stream = options.displayMedia === true
    ? await browserRealtimeGetDisplayMedia(mediaDevices, constraints)
    : await browserRealtimeGetUserMedia(mediaDevices, constraints);
  const sources = await Promise.all(browserRealtimeMediaTracks(stream).map((track) => createBrowserRealtimeMediaTrackSource({
    track,
    ...(options.processorFactory !== undefined ? { processorFactory: options.processorFactory } : {}),
    ...(options.processorConstructor !== undefined ? { processorConstructor: options.processorConstructor } : {}),
    ...(options.participantIdentity !== undefined ? { participantIdentity: options.participantIdentity } : {}),
    ...(options.participantSid !== undefined ? { participantSid: options.participantSid } : {}),
    ...(options.source !== undefined ? { source: options.source } : {}),
    ...(options.mimeType !== undefined ? { mimeType: options.mimeType } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    ...(options.frameMetadata !== undefined ? { frameMetadata: options.frameMetadata } : {}),
    ...(options.mapFrame !== undefined ? { mapFrame: options.mapFrame } : {}),
    ...(options.closeRawFrames !== undefined ? { closeRawFrames: options.closeRawFrames } : {}),
    ...(options.skipUnmappedFrames !== undefined ? { skipUnmappedFrames: options.skipUnmappedFrames } : {})
  })));
  return {
    stream,
    sources,
    stop: () => {
      for (const source of sources) {
        source.stop();
      }
    }
  };
}

export async function subscribeBrowserRealtimeMediaCapture(
  options: BrowserRealtimeMediaCaptureSubscriptionOptions
): Promise<BrowserRealtimeMediaCaptureSubscription> {
  const capture = await createBrowserRealtimeMediaCapture(options);
  const subscriptions = capture.sources.map((source) => options.adapter.subscribeMediaFrameSource({
    frames: source.frames,
    kind: source.kind,
    track: source.track,
    ...(options.participantIdentity !== undefined ? { participantIdentity: options.participantIdentity } : {}),
    ...(options.participantSid !== undefined ? { participantSid: options.participantSid } : {}),
    ...(options.appendSource !== undefined ? { source: options.appendSource } : {}),
    ...(options.subscriptionMetadata !== undefined ? { metadata: options.subscriptionMetadata } : {}),
    ...(options.commitOnFinalFrame !== undefined ? { commitOnFinalFrame: options.commitOnFinalFrame } : {}),
    ...(options.commitOnEnd !== undefined ? { commitOnEnd: options.commitOnEnd } : {}),
    ...(options.commitMetadata !== undefined ? { commitMetadata: options.commitMetadata } : {})
  }));
  return {
    capture,
    subscriptions,
    closed: Promise.all(subscriptions.map((subscription) => subscription.closed)),
    stop: () => {
      for (const subscription of subscriptions) {
        subscription.stop();
      }
      capture.stop();
    }
  };
}

/**
 * Decides what one turn signal means: interrupt the running response, append a final transcript, or
 * commit the turn. Pure: it keeps no state of its own; pass the returned `state` back with the next
 * signal.
 *
 * @param signal - The signal.
 * @param context - The session status, pending input, turn handling options and detector state. All
 * optional; the mode defaults to `manual`.
 * @returns The actions and the new detector state.
 */
export function evaluateRealtimeTurnSignal(
  signal: RealtimeTurnSignal,
  context: RealtimeTurnSignalContext = {}
): RealtimeTurnSignalEvaluation {
  const turnHandling = context.turnHandling ?? {};
  const detection = turnHandling.turnDetection ?? { mode: "manual" };
  const previousState = context.state ?? { signalCount: 0 };
  const timestampMs = signal.timestampMs ?? previousState.lastSignalAtMs ?? 0;
  const probability = realtimeTurnSignalProbability(signal);
  const speechThreshold = detection.speechProbabilityThreshold ?? 0.55;
  const silenceThreshold = detection.silenceProbabilityThreshold ?? 0.25;
  const interruptThreshold = detection.interruptProbabilityThreshold ?? Math.max(0.72, speechThreshold);
  const minSpeechMs = detection.minSpeechMs ?? 160;
  const minSilenceMs = detection.minSilenceMs ?? 480;
  const maxTurnMs = detection.maxTurnMs ?? 30_000;
  const activeResponse = context.activeResponse === true || context.status === "responding";
  const pendingInputCount = context.pendingInputCount ?? 0;
  const isSpeech = signal.kind === "speech" ||
    signal.kind === "interruption" ||
    (signal.kind === "audio_level" && probability !== undefined && probability >= speechThreshold);
  const isSilence = signal.kind === "silence" ||
    (signal.kind === "audio_level" && probability !== undefined && probability <= silenceThreshold);

  const speechStartedAtMs = isSpeech
    ? previousState.speechStartedAtMs ?? timestampMs
    : previousState.speechStartedAtMs;
  const lastSpeechAtMs = isSpeech ? timestampMs : previousState.lastSpeechAtMs;
  const silenceStartedAtMs = isSpeech
    ? undefined
    : isSilence && previousState.lastSpeechAtMs !== undefined
      ? previousState.silenceStartedAtMs ?? timestampMs
      : previousState.silenceStartedAtMs;
  const state = realtimeTurnSignalDetectorState({
    signalCount: previousState.signalCount + 1,
    ...(speechStartedAtMs !== undefined ? { speechStartedAtMs } : {}),
    ...(lastSpeechAtMs !== undefined ? { lastSpeechAtMs } : {}),
    ...(silenceStartedAtMs !== undefined ? { silenceStartedAtMs } : {}),
    lastSignalAtMs: timestampMs,
    ...(previousState.lastCommitAtMs !== undefined ? { lastCommitAtMs: previousState.lastCommitAtMs } : {})
  });

  const speechDurationMs = state.speechStartedAtMs !== undefined && state.lastSpeechAtMs !== undefined
    ? Math.max(0, state.lastSpeechAtMs - state.speechStartedAtMs)
    : 0;
  const silenceDurationMs = isSilence && state.lastSpeechAtMs !== undefined
    ? Math.max(0, timestampMs - state.lastSpeechAtMs)
    : 0;
  const turnAgeMs = state.speechStartedAtMs !== undefined
    ? Math.max(0, timestampMs - state.speechStartedAtMs)
    : 0;
  const shouldAppendTranscript = Boolean(signal.text?.trim()) &&
    signal.kind === "transcript.final" &&
    (detection.appendTranscript ?? true);
  const pendingAfterAppend = pendingInputCount + (shouldAppendTranscript ? 1 : 0);
  const canCommit = !activeResponse && pendingAfterAppend > 0;
  const actions: RealtimeTurnSignalAction[] = [];

  if (
    activeResponse &&
    (turnHandling.interruption?.enabled ?? true) &&
    probability !== undefined &&
    probability >= interruptThreshold &&
    (signal.kind === "speech" || signal.kind === "audio_level" || signal.kind === "interruption")
  ) {
    actions.push(realtimeTurnSignalAction("interrupt_response", "speaker_started_during_response", probability, {
      threshold: interruptThreshold
    }));
  }

  if (shouldAppendTranscript) {
    actions.push(realtimeTurnSignalAction("append_transcript", "final_transcript", 1, {
      textLength: signal.text?.trim().length ?? 0
    }));
  }

  if (signal.kind === "manual.commit" && canCommit) {
    actions.push(realtimeTurnSignalAction("commit_turn", "manual_signal", 1));
  } else if (
    signal.kind === "transcript.final" &&
    canCommit &&
    ((detection.commitOnFinalTranscript ?? false) || detection.mode === "stt" || detection.mode === "realtime_llm")
  ) {
    actions.push(realtimeTurnSignalAction("commit_turn", "final_transcript", 1));
  } else if (
    canCommit &&
    (detection.mode === "vad" || detection.mode === "custom") &&
    isSilence &&
    speechDurationMs >= minSpeechMs &&
    silenceDurationMs >= minSilenceMs
  ) {
    actions.push(realtimeTurnSignalAction("commit_turn", "speech_then_silence", probability ?? 1, {
      speechDurationMs,
      silenceDurationMs,
      minSpeechMs,
      minSilenceMs
    }));
  } else if (
    canCommit &&
    maxTurnMs > 0 &&
    turnAgeMs >= maxTurnMs &&
    (detection.mode === "vad" || detection.mode === "custom" || detection.mode === "stt")
  ) {
    actions.push(realtimeTurnSignalAction("commit_turn", "max_turn_age", probability ?? 1, {
      turnAgeMs,
      maxTurnMs
    }));
  }

  return {
    signal,
    mode: detection.mode,
    previousState,
    state,
    actions,
    evidence: {
      pendingInputCount,
      pendingAfterAppend,
      activeResponse,
      isSpeech,
      isSilence,
      speechDurationMs,
      silenceDurationMs,
      turnAgeMs,
      thresholds: {
        speechProbability: speechThreshold,
        silenceProbability: silenceThreshold,
        interruptProbability: interruptThreshold,
        minSpeechMs,
        minSilenceMs,
        maxTurnMs
      }
    }
  };
}

function normalizeRealtimeTurnSignal(
  signal: RealtimeTurnSignal,
  state: RealtimeTurnSignalDetectorState
): RealtimeTurnSignal {
  return {
    kind: signal.kind,
    timestampMs: signal.timestampMs ?? (state.lastSignalAtMs !== undefined ? state.lastSignalAtMs + 1 : 0),
    ...(signal.source !== undefined ? { source: signal.source } : {}),
    ...(signal.probability !== undefined ? { probability: clamp01(signal.probability) } : {}),
    ...(signal.audioLevel !== undefined ? { audioLevel: clamp01(signal.audioLevel) } : {}),
    ...(signal.text !== undefined ? { text: signal.text } : {}),
    ...(signal.final !== undefined ? { final: signal.final } : {}),
    ...(signal.durationMs !== undefined ? { durationMs: Math.max(0, signal.durationMs) } : {}),
    ...(signal.metadata !== undefined ? { metadata: signal.metadata } : {})
  };
}

function realtimeTurnSignalProbability(signal: RealtimeTurnSignal): number | undefined {
  return signal.probability !== undefined
    ? clamp01(signal.probability)
    : signal.audioLevel !== undefined
      ? clamp01(signal.audioLevel)
      : undefined;
}

function realtimeTurnSignalAction(
  kind: RealtimeTurnSignalActionKind,
  reason: string,
  confidence: number,
  metadata?: JsonObject
): RealtimeTurnSignalAction {
  return {
    kind,
    reason,
    confidence: clamp01(confidence),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function realtimeTurnSignalDetectorState(state: RealtimeTurnSignalDetectorState): RealtimeTurnSignalDetectorState {
  return {
    signalCount: Math.max(0, state.signalCount),
    ...(state.speechStartedAtMs !== undefined ? { speechStartedAtMs: state.speechStartedAtMs } : {}),
    ...(state.lastSpeechAtMs !== undefined ? { lastSpeechAtMs: state.lastSpeechAtMs } : {}),
    ...(state.silenceStartedAtMs !== undefined ? { silenceStartedAtMs: state.silenceStartedAtMs } : {}),
    ...(state.lastSignalAtMs !== undefined ? { lastSignalAtMs: state.lastSignalAtMs } : {}),
    ...(state.lastCommitAtMs !== undefined ? { lastCommitAtMs: state.lastCommitAtMs } : {})
  };
}

function resetRealtimeTurnSignalDetectorState(
  state: RealtimeTurnSignalDetectorState,
  timestampMs: number | undefined
): RealtimeTurnSignalDetectorState {
  return {
    signalCount: state.signalCount,
    ...(state.lastSignalAtMs !== undefined ? { lastSignalAtMs: state.lastSignalAtMs } : {}),
    ...(timestampMs !== undefined ? { lastCommitAtMs: timestampMs } : state.lastCommitAtMs !== undefined ? { lastCommitAtMs: state.lastCommitAtMs } : {})
  };
}

function realtimeTurnSignalToJson(signal: RealtimeTurnSignal): JsonObject {
  return toJsonObject(signal);
}

function realtimeTurnSignalDetectorStateToJson(state: RealtimeTurnSignalDetectorState): JsonObject {
  return toJsonObject(state);
}

function realtimeTurnSignalActionToJson(action: RealtimeTurnSignalAction): JsonObject {
  return toJsonObject(action);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

/**
 * Rebuilds a session's turns from its recorded events: each turn's input, model stream, deltas, output
 * and interruptions, plus the session status and the full timeline.
 *
 * @param events - Realtime events, from any number of sessions.
 * @param sessionId - Keep only this session's events. Without it, every event is used and the replay
 * takes the earliest event's session id.
 * @returns The replay.
 */
export function buildRealtimeReplay(events: readonly RealtimeEvent[], sessionId?: string): RealtimeReplay {
  const timeline = [...events]
    .filter((event) => !sessionId || event.sessionId === sessionId)
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const replaySessionId = sessionId ?? timeline[0]?.sessionId ?? "unknown";
  const turns = new Map<string, RealtimeReplayTurn>();
  let startedAt: string | undefined;
  let closedAt: string | undefined;
  let status: RealtimeSessionStatus = "idle";

  for (const event of timeline) {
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

    const turnId = stringValue(event.data.turnId);
    if (!turnId) {
      continue;
    }

    if (event.kind === "realtime.turn.committed") {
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
      const source = stringValue(event.data.source);
      const reason = stringValue(event.data.reason);
      const probability = numberValue(event.data.probability);
      const atOffsetMs = numberValue(event.data.atOffsetMs);
      const metadata = objectValue(event.data.metadata);
      const interruption: RealtimeReplayInterruption = {
        timestamp: event.timestamp,
        ...(source !== undefined ? { source } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(probability !== undefined ? { probability } : {}),
        ...(atOffsetMs !== undefined ? { atOffsetMs } : {}),
        ...(metadata !== undefined ? { metadata } : {})
      };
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

  return {
    sessionId: replaySessionId,
    status,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(closedAt !== undefined ? { closedAt } : {}),
    turns: [...turns.values()].sort((a, b) => a.turnIndex - b.turnIndex),
    timeline
  };
}

class RealtimeDataChannelEventSink implements RealtimeEventStore {
  constructor(
    private readonly store: RealtimeEventStore,
    private readonly onEvent: (event: RealtimeEvent) => Promise<void>
  ) {}

  async record(event: RealtimeEvent): Promise<void> {
    await this.store.record(event);
    await this.onEvent(event);
  }

  list(sessionId?: string): Promise<RealtimeEvent[]> {
    return this.store.list(sessionId);
  }
}

interface BrowserRealtimeMediaFrameSourceOptions {
  readonly browserTrack: BrowserRealtimeMediaStreamTrackLike;
  readonly omegaTrack: RealtimeRoomMediaTrackLike;
  readonly kind: RealtimeRoomMediaKind;
  readonly participantIdentity?: string;
  readonly participantSid?: string;
  readonly frameMetadata?: JsonObject;
  readonly mapFrame?: BrowserRealtimeMediaFrameMapper;
  readonly closeRawFrames: boolean;
  readonly skipUnmappedFrames: boolean;
}

interface RealtimeMediaSubscriptionRecordInput {
  readonly kind: RealtimeRoomMediaKind;
  readonly track?: RealtimeRoomMediaTrackLike;
  readonly participantIdentity?: string;
  readonly stop: () => void;
  readonly closed?: Promise<void>;
}

const emptyRealtimeMediaFrameSource: RealtimeRoomMediaFrameSource = {
  async *[Symbol.asyncIterator](): AsyncIterator<unknown> {}
};

function bindRealtimeTransportMediaSource(
  adapter: RealtimeRoomDataChannelAdapter,
  source: RealtimeTransportMediaSource
): RealtimeRoomMediaTrackSubscription {
  if (isRealtimeTransportFrameSource(source)) {
    return adapter.subscribeMediaFrameSource({
      frames: source.frames,
      kind: source.kind,
      ...(source.track !== undefined ? { track: source.track } : {}),
      ...(source.participant !== undefined ? { participant: source.participant } : {}),
      ...(source.participantIdentity !== undefined ? { participantIdentity: source.participantIdentity } : {}),
      ...(source.participantSid !== undefined ? { participantSid: source.participantSid } : {}),
      ...(source.source !== undefined ? { source: source.source } : {}),
      ...(source.metadata !== undefined ? { metadata: source.metadata } : {}),
      ...(source.frameMetadata !== undefined ? { frameMetadata: source.frameMetadata } : {}),
      ...(source.commitOnFinalFrame !== undefined ? { commitOnFinalFrame: source.commitOnFinalFrame } : {}),
      ...(source.commitOnEnd !== undefined ? { commitOnEnd: source.commitOnEnd } : {}),
      ...(source.commitMetadata !== undefined ? { commitMetadata: source.commitMetadata } : {})
    });
  }
  return adapter.subscribeMediaTrack({
    track: source.track,
    ...(source.kind !== undefined ? { kind: source.kind } : {}),
    ...(source.participant !== undefined ? { participant: source.participant } : {}),
    ...(source.participantIdentity !== undefined ? { participantIdentity: source.participantIdentity } : {}),
    ...(source.participantSid !== undefined ? { participantSid: source.participantSid } : {}),
    ...(source.frameEventName !== undefined ? { frameEventName: source.frameEventName } : {}),
    ...(source.endedEventName !== undefined ? { endedEventName: source.endedEventName } : {}),
    ...(source.source !== undefined ? { source: source.source } : {}),
    ...(source.metadata !== undefined ? { metadata: source.metadata } : {}),
    ...(source.frameMetadata !== undefined ? { frameMetadata: source.frameMetadata } : {}),
    ...(source.commitOnFinalFrame !== undefined ? { commitOnFinalFrame: source.commitOnFinalFrame } : {}),
    ...(source.commitMetadata !== undefined ? { commitMetadata: source.commitMetadata } : {})
  });
}

function isRealtimeTransportFrameSource(
  source: RealtimeTransportMediaSource
): source is RealtimeTransportFrameSource {
  return "frames" in source;
}

function realtimeTransportStatsSnapshotsFromSample(
  sample: RealtimeTransportStatsSnapshot | readonly RealtimeTransportStatsSnapshot[] | undefined
): RealtimeTransportStatsSnapshot[] {
  if (sample === undefined) {
    return [];
  }
  return Array.isArray(sample) ? [...sample] as RealtimeTransportStatsSnapshot[] : [sample as RealtimeTransportStatsSnapshot];
}

function realtimeTransportStatsSnapshotsWithMetadata(
  snapshots: readonly RealtimeTransportStatsSnapshot[],
  metadata: JsonObject | undefined
): RealtimeTransportStatsSnapshot[] {
  if (metadata === undefined) {
    return [...snapshots];
  }
  return snapshots.map((snapshot) => ({
    ...snapshot,
    metadata: mergeRealtimeOptionalMetadata(snapshot.metadata, metadata)!
  }));
}

function browserRealtimeDefaultConstraints(displayMedia: boolean): JsonObject {
  return displayMedia ? { video: true, audio: true } : { audio: true, video: false };
}

function browserRealtimeMediaDevicesFromGlobal(): BrowserRealtimeMediaDevicesLike | undefined {
  return (globalThis as unknown as { readonly navigator?: { readonly mediaDevices?: BrowserRealtimeMediaDevicesLike } }).navigator?.mediaDevices;
}

async function browserRealtimeGetUserMedia(
  mediaDevices: BrowserRealtimeMediaDevicesLike | undefined,
  constraints: JsonObject
): Promise<BrowserRealtimeMediaStreamLike> {
  if (typeof mediaDevices?.getUserMedia !== "function") {
    throw new Error("Browser realtime media capture requires mediaDevices.getUserMedia.");
  }
  return mediaDevices.getUserMedia(constraints);
}

async function browserRealtimeGetDisplayMedia(
  mediaDevices: BrowserRealtimeMediaDevicesLike | undefined,
  constraints: JsonObject
): Promise<BrowserRealtimeMediaStreamLike> {
  if (typeof mediaDevices?.getDisplayMedia !== "function") {
    throw new Error("Browser realtime display capture requires mediaDevices.getDisplayMedia.");
  }
  return mediaDevices.getDisplayMedia(constraints);
}

function browserRealtimeMediaTracks(stream: BrowserRealtimeMediaStreamLike): BrowserRealtimeMediaStreamTrackLike[] {
  const tracks = stream.getTracks?.() ?? [
    ...(stream.getAudioTracks?.() ?? []),
    ...(stream.getVideoTracks?.() ?? [])
  ];
  return [...new Set(tracks)].filter((track) => realtimeRoomMediaKindFromUnknown(track.kind) !== undefined);
}

function browserRealtimeOmegaTrack(
  track: BrowserRealtimeMediaStreamTrackLike,
  kind: RealtimeRoomMediaKind,
  options: BrowserRealtimeMediaTrackSourceOptions
): RealtimeRoomMediaTrackLike {
  const browser = toJsonObject({
    ...(track.id !== undefined ? { trackId: track.id } : {}),
    ...(track.label !== undefined ? { label: track.label } : {}),
    ...(track.enabled !== undefined ? { enabled: track.enabled } : {}),
    ...(track.muted !== undefined ? { muted: track.muted } : {}),
    ...(track.readyState !== undefined ? { readyState: track.readyState } : {}),
    ...(track.getSettings !== undefined ? { settings: track.getSettings() } : {}),
    ...(track.getConstraints !== undefined ? { constraints: track.getConstraints() } : {})
  });
  return {
    ...(track.id !== undefined ? { id: track.id } : {}),
    kind,
    source: options.source ?? "browser.capture",
    ...(track.label !== undefined ? { name: track.label } : {}),
    ...(options.mimeType !== undefined ? { mimeType: options.mimeType } : {}),
    ...(options.participantIdentity !== undefined ? { participantIdentity: options.participantIdentity } : {}),
    ...(options.participantSid !== undefined ? { participantSid: options.participantSid } : {}),
    metadata: toJsonObject({
      ...(options.metadata ?? {}),
      browser
    })
  };
}

async function browserRealtimeMediaRawSource(
  options: BrowserRealtimeMediaTrackSourceOptions
): Promise<RealtimeRoomMediaFrameSource> {
  if (options.processor !== undefined) {
    return browserRealtimeProcessorReadable(options.processor);
  }
  if (options.processorFactory !== undefined) {
    return browserRealtimeProcessorReadable(await options.processorFactory(options.track));
  }
  const Processor = options.processorConstructor ?? browserRealtimeProcessorConstructorFromGlobal();
  if (Processor === undefined) {
    throw new Error("Browser realtime media capture requires a track processor or processorFactory.");
  }
  return browserRealtimeProcessorReadable(new Processor({ track: options.track }));
}

function browserRealtimeProcessorConstructorFromGlobal():
  | (new (options: { readonly track: BrowserRealtimeMediaStreamTrackLike }) => BrowserRealtimeMediaTrackProcessorLike)
  | undefined {
  return (globalThis as {
    readonly MediaStreamTrackProcessor?: new (options: { readonly track: BrowserRealtimeMediaStreamTrackLike }) => BrowserRealtimeMediaTrackProcessorLike;
  }).MediaStreamTrackProcessor;
}

function browserRealtimeProcessorReadable(
  processor: BrowserRealtimeMediaTrackProcessorLike | RealtimeRoomMediaFrameSource
): RealtimeRoomMediaFrameSource {
  if (isBrowserRealtimeMediaTrackProcessorLike(processor)) {
    return processor.readable;
  }
  return processor;
}

function isBrowserRealtimeMediaTrackProcessorLike(value: unknown): value is BrowserRealtimeMediaTrackProcessorLike {
  const objectValue = objectFromUnknown(value);
  return objectValue !== undefined && objectValue.readable !== undefined;
}

function browserRealtimeMediaFrameSource(
  rawSource: RealtimeRoomMediaFrameSource,
  options: BrowserRealtimeMediaFrameSourceOptions
): RealtimeRoomMediaFrameSource {
  return {
    async *[Symbol.asyncIterator](): AsyncIterator<RealtimeRoomMediaFrame> {
      const iterator = realtimeMediaFrameSourceIterator(rawSource);
      let sequence = 1;
      let completed = false;
      try {
        while (true) {
          const item = await iterator.next();
          if (item.done === true) {
            completed = true;
            break;
          }
          const context: BrowserRealtimeMediaFrameContext = {
            rawFrame: item.value,
            browserTrack: options.browserTrack,
            omegaTrack: options.omegaTrack,
            kind: options.kind,
            sequence,
            ...(options.participantIdentity !== undefined ? { participantIdentity: options.participantIdentity } : {}),
            ...(options.participantSid !== undefined ? { participantSid: options.participantSid } : {})
          };
          sequence += 1;
          let frame: RealtimeRoomMediaFrame | undefined;
          try {
            const mapped = options.mapFrame !== undefined
              ? await options.mapFrame(item.value, context)
              : item.value as RealtimeRoomMediaPayload | RealtimeRoomMediaFrame | undefined;
            frame = browserRealtimeFrameFromMappedFrame(mapped, context, options.frameMetadata);
          } finally {
            if (options.closeRawFrames) {
              browserRealtimeCloseRawFrame(item.value);
            }
          }
          if (frame === undefined) {
            if (options.skipUnmappedFrames) {
              continue;
            }
            throw new Error("Browser realtime media frame mapper must return binary data, a media URL, or a RealtimeRoomMediaFrame.");
          }
          yield frame;
        }
      } finally {
        if (!completed) {
          await iterator.return?.();
        }
      }
    }
  };
}

function browserRealtimeFrameFromMappedFrame(
  mapped: RealtimeRoomMediaPayload | RealtimeRoomMediaFrame | undefined,
  context: BrowserRealtimeMediaFrameContext,
  frameMetadata: JsonObject | undefined
): RealtimeRoomMediaFrame | undefined {
  if (mapped === undefined) {
    return undefined;
  }
  const objectPayload = objectFromUnknown(mapped);
  const sourceFrame = objectPayload === undefined
    ? browserRealtimePayloadFrame(realtimeRoomMediaPayloadFromUnknown(mapped), context)
    : realtimeRoomMediaFrameFromSourceItem(mapped, {
      frames: emptyRealtimeMediaFrameSource,
      kind: context.kind,
      track: context.omegaTrack,
      ...(context.participantIdentity !== undefined ? { participantIdentity: context.participantIdentity } : {}),
      ...(context.participantSid !== undefined ? { participantSid: context.participantSid } : {})
    });
  if (sourceFrame === undefined) {
    return undefined;
  }
  if (sourceFrame.data === undefined && sourceFrame.url === undefined) {
    return undefined;
  }
  const timestampMs = sourceFrame.timestampMs ?? browserRealtimeFrameTimestampMs(context.rawFrame);
  const durationMs = sourceFrame.durationMs ?? browserRealtimeFrameDurationMs(context.rawFrame);
  const metadata = mergeBrowserRealtimeFrameMetadata(frameMetadata, sourceFrame.metadata);
  return {
    kind: sourceFrame.kind,
    ...(sourceFrame.data !== undefined ? { data: sourceFrame.data } : {}),
    ...(sourceFrame.url !== undefined ? { url: sourceFrame.url } : {}),
    ...(sourceFrame.mimeType !== undefined ? { mimeType: sourceFrame.mimeType } : {}),
    track: sourceFrame.track ?? context.omegaTrack,
    ...(sourceFrame.participant !== undefined ? { participant: sourceFrame.participant } : {}),
    ...(sourceFrame.participantIdentity !== undefined ? { participantIdentity: sourceFrame.participantIdentity } : {}),
    ...(sourceFrame.participantSid !== undefined ? { participantSid: sourceFrame.participantSid } : {}),
    sequence: sourceFrame.sequence ?? context.sequence,
    ...(timestampMs !== undefined ? { timestampMs } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(sourceFrame.final !== undefined ? { final: sourceFrame.final } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function browserRealtimePayloadFrame(
  payload: RealtimeRoomMediaPayload | undefined,
  context: BrowserRealtimeMediaFrameContext
): RealtimeRoomMediaFrame | undefined {
  if (payload === undefined) {
    return undefined;
  }
  return {
    kind: context.kind,
    data: payload,
    track: context.omegaTrack,
    ...(context.participantIdentity !== undefined ? { participantIdentity: context.participantIdentity } : {}),
    ...(context.participantSid !== undefined ? { participantSid: context.participantSid } : {}),
    sequence: context.sequence
  };
}

function browserRealtimeFrameTimestampMs(rawFrame: unknown): number | undefined {
  const objectValue = objectFromUnknown(rawFrame);
  return numberFromUnknown(objectValue?.timestampMs) ?? browserRealtimeMicrosToMs(numberFromUnknown(objectValue?.timestamp));
}

function browserRealtimeFrameDurationMs(rawFrame: unknown): number | undefined {
  const objectValue = objectFromUnknown(rawFrame);
  return objectValue === undefined ? undefined : numberFromUnknown(ownField(objectValue, "durationMs")) ?? browserRealtimeMicrosToMs(numberFromUnknown(ownField(objectValue, "duration")));
}

function browserRealtimeMicrosToMs(value: number | undefined): number | undefined {
  return value === undefined ? undefined : value / 1000;
}

function mergeBrowserRealtimeFrameMetadata(
  frameMetadata: JsonObject | undefined,
  sourceMetadata: JsonObject | undefined
): JsonObject | undefined {
  if (frameMetadata === undefined && sourceMetadata === undefined) {
    return undefined;
  }
  return toJsonObject({
    ...(frameMetadata ?? {}),
    ...(sourceMetadata ?? {})
  });
}

function browserRealtimeCloseRawFrame(frame: unknown): void {
  const close = (frame as { readonly close?: unknown } | undefined)?.close;
  if (typeof close === "function") {
    close.call(frame);
  }
}

function realtimeMediaSubscriptionRecord(
  input: RealtimeMediaSubscriptionRecordInput & { readonly closed: Promise<void> }
): RealtimeRoomMediaFrameSourceSubscription;
function realtimeMediaSubscriptionRecord(input: RealtimeMediaSubscriptionRecordInput): RealtimeRoomMediaTrackSubscription;
function realtimeMediaSubscriptionRecord(
  input: RealtimeMediaSubscriptionRecordInput
): RealtimeRoomMediaTrackSubscription | RealtimeRoomMediaFrameSourceSubscription {
  const trackId = input.track?.id ?? input.track?.sid;
  return {
    id: createId("rt_track_sub"),
    ...(trackId !== undefined ? { trackId } : {}),
    ...(input.participantIdentity !== undefined ? { participantIdentity: input.participantIdentity } : {}),
    kind: input.kind,
    stop: input.stop,
    ...(input.closed !== undefined ? { closed: input.closed } : {})
  };
}

function realtimeTransportTrackSourceFromAdapterObject(
  source: RealtimeTransportAdapterTrackBinding,
  defaultPeer: RealtimeTransportPeerLike | undefined,
  defaultCall: RealtimeTransportCallLike | undefined,
  defaultMetadata: JsonObject | undefined
): RealtimeTransportTrackSource {
  const peer = source.peer ?? defaultPeer;
  const call = source.call ?? defaultCall;
  const metadata = realtimeTransportAdapterObjectMetadata(
    mergeRealtimeOptionalMetadata(defaultMetadata, source.metadata),
    peer,
    call
  );
  const commitMetadata = metadata !== undefined
    ? mergeRealtimeOptionalMetadata(source.commitMetadata, metadata)
    : source.commitMetadata;
  return {
    ...(source.id !== undefined ? { id: source.id } : {}),
    ...(source.kind !== undefined ? { kind: source.kind } : {}),
    track: source.track,
    ...(peer !== undefined ? { participant: realtimeTransportPeerParticipant(peer) } : {}),
    ...(source.participantIdentity !== undefined ? { participantIdentity: source.participantIdentity } : {}),
    ...(source.participantSid !== undefined ? { participantSid: source.participantSid } : {}),
    ...(source.frameEventName !== undefined ? { frameEventName: source.frameEventName } : {}),
    ...(source.endedEventName !== undefined ? { endedEventName: source.endedEventName } : {}),
    ...(source.source !== undefined ? { source: source.source } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(metadata !== undefined ? { frameMetadata: metadata } : {}),
    ...(source.commitOnFinalFrame !== undefined ? { commitOnFinalFrame: source.commitOnFinalFrame } : {}),
    ...(commitMetadata !== undefined ? { commitMetadata } : {})
  };
}

function realtimeTransportFrameSourceFromAdapterObject(
  source: RealtimeTransportAdapterFrameSourceBinding,
  defaultPeer: RealtimeTransportPeerLike | undefined,
  defaultCall: RealtimeTransportCallLike | undefined,
  defaultMetadata: JsonObject | undefined
): RealtimeTransportFrameSource {
  const peer = source.peer ?? defaultPeer;
  const call = source.call ?? defaultCall;
  const metadata = realtimeTransportAdapterObjectMetadata(
    mergeRealtimeOptionalMetadata(defaultMetadata, source.metadata),
    peer,
    call
  );
  const commitMetadata = metadata !== undefined
    ? mergeRealtimeOptionalMetadata(source.commitMetadata, metadata)
    : source.commitMetadata;
  return {
    ...(source.id !== undefined ? { id: source.id } : {}),
    frames: source.frames,
    kind: source.kind,
    ...(source.track !== undefined ? { track: source.track } : {}),
    ...(peer !== undefined ? { participant: realtimeTransportPeerParticipant(peer) } : {}),
    ...(source.participantIdentity !== undefined ? { participantIdentity: source.participantIdentity } : {}),
    ...(source.participantSid !== undefined ? { participantSid: source.participantSid } : {}),
    ...(source.source !== undefined ? { source: source.source } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(metadata !== undefined ? { frameMetadata: metadata } : {}),
    ...(source.commitOnFinalFrame !== undefined ? { commitOnFinalFrame: source.commitOnFinalFrame } : {}),
    ...(source.commitOnEnd !== undefined ? { commitOnEnd: source.commitOnEnd } : {}),
    ...(commitMetadata !== undefined ? { commitMetadata } : {})
  };
}

function realtimeTransportStatsPollerFromAdapterObject(
  poller: RealtimeTransportAdapterStatsPoller,
  defaultPeer: RealtimeTransportPeerLike | undefined,
  defaultCall: RealtimeTransportCallLike | undefined
): RealtimeTransportStatsPoller {
  const peer = poller.peer ?? defaultPeer;
  const call = poller.call ?? defaultCall;
  const metadata = realtimeTransportAdapterObjectMetadata(poller.metadata, peer, call);
  return {
    ...(poller.id !== undefined ? { id: poller.id } : {}),
    ...(poller.source !== undefined ? { source: poller.source } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    sample: poller.sample.bind(poller)
  };
}

function realtimeTransportInterruptSinkFromAdapterObject(
  controller: RealtimeTransportInterruptController,
  defaultPeer: RealtimeTransportPeerLike | undefined,
  defaultCall: RealtimeTransportCallLike | undefined
): RealtimeTransportInterruptSink {
  const peer = controller.peer ?? defaultPeer;
  const call = controller.call ?? defaultCall;
  const metadata = realtimeTransportAdapterObjectMetadata(controller.metadata, peer, call);
  return {
    ...(controller.id !== undefined ? { id: controller.id } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    interrupt: (event, options) => controller.interrupt({
      event,
      options,
      ...(peer !== undefined ? { peer } : {}),
      ...(call !== undefined ? { call } : {}),
      ...(metadata !== undefined ? { metadata } : {})
    })
  };
}

function realtimeTransportAdapterObjectMetadata(
  metadata: JsonObject | undefined,
  peer: RealtimeTransportPeerLike | undefined,
  call: RealtimeTransportCallLike | undefined
): JsonObject | undefined {
  const value = toJsonObject({
    ...(metadata ?? {}),
    ...(peer !== undefined ? { peer: realtimeTransportPeerMetadata(peer) } : {}),
    ...(call !== undefined ? { call: realtimeTransportCallMetadata(call) } : {})
  });
  return Object.keys(value).length > 0 ? value : undefined;
}

function realtimeTransportPeerMetadata(peer: RealtimeTransportPeerLike): JsonObject {
  return toJsonObject({
    ...(peer.id !== undefined ? { id: peer.id } : {}),
    ...(peer.identity !== undefined ? { identity: peer.identity } : {}),
    ...(peer.sid !== undefined ? { sid: peer.sid } : {}),
    ...(peer.name !== undefined ? { name: peer.name } : {}),
    ...(peer.metadata !== undefined ? { metadata: peer.metadata } : {})
  });
}

function realtimeTransportCallMetadata(call: RealtimeTransportCallLike): JsonObject {
  return toJsonObject({
    ...(call.id !== undefined ? { id: call.id } : {}),
    ...(call.provider !== undefined ? { provider: call.provider } : {}),
    ...(call.direction !== undefined ? { direction: call.direction } : {}),
    ...(call.from !== undefined ? { from: call.from } : {}),
    ...(call.to !== undefined ? { to: call.to } : {}),
    ...(call.state !== undefined ? { state: call.state } : {}),
    ...(call.startedAt !== undefined ? { startedAt: call.startedAt } : {}),
    ...(call.endedAt !== undefined ? { endedAt: call.endedAt } : {}),
    ...(call.metadata !== undefined ? { metadata: call.metadata } : {})
  });
}

function realtimeTransportPeerParticipant(peer: RealtimeTransportPeerLike): RealtimeRoomParticipantLike {
  return {
    ...(peer.identity !== undefined ? { identity: peer.identity } : {}),
    ...(peer.sid !== undefined ? { sid: peer.sid } : {}),
    ...(peer.name !== undefined ? { name: peer.name } : {}),
    ...(peer.metadata !== undefined ? { metadata: JSON.stringify(peer.metadata) } : {})
  };
}

function isAsyncIterable(source: RealtimeRoomMediaFrameSource): source is AsyncIterable<unknown> {
  return typeof (source as { readonly [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === "function";
}

function isRealtimeMediaReadableStreamLike(
  source: RealtimeRoomMediaFrameSource
): source is RealtimeMediaReadableStreamLike<unknown> {
  return typeof (source as { readonly getReader?: unknown }).getReader === "function";
}

function realtimeMediaFrameSourceIterator(source: RealtimeRoomMediaFrameSource): AsyncIterator<unknown> {
  if (isAsyncIterable(source)) {
    return source[Symbol.asyncIterator]();
  }
  if (!isRealtimeMediaReadableStreamLike(source)) {
    throw new Error("Realtime media frame source must be async iterable or readable stream-like.");
  }
  const reader = source.getReader();
  return {
    async next(): Promise<IteratorResult<unknown>> {
      const result = await reader.read();
      if (result.done === true) {
        reader.releaseLock?.();
        return { done: true, value: undefined };
      }
      return { done: false, value: result.value };
    },
    async return(): Promise<IteratorResult<unknown>> {
      await reader.cancel?.("omega realtime media source stopped");
      reader.releaseLock?.();
      return { done: true, value: undefined };
    }
  };
}

function realtimeRoomMediaFrameFromSourceItem(
  item: unknown,
  options: RealtimeRoomMediaFrameSourceSubscriptionOptions
): RealtimeRoomMediaFrame {
  const objectPayload = objectFromUnknown(item);
  const track = options.track ?? realtimeRoomMediaTrackFromUnknown(ownPayloadField(objectPayload, "track"));
  const participant = options.participant ?? realtimeRoomParticipantFromUnknown(ownPayloadField(objectPayload, "participant"));
  const data = objectPayload === undefined
    ? realtimeRoomMediaPayloadFromUnknown(item)
    : realtimeRoomMediaPayloadFromUnknown(ownPayloadField(objectPayload, "data") ?? ownPayloadField(objectPayload, "bytes") ?? ownPayloadField(objectPayload, "payload"));
  const kind = realtimeRoomMediaKindFromUnknown(ownPayloadField(objectPayload, "kind")) ?? options.kind;
  const participantIdentity = options.participantIdentity ??
    stringFromUnknown(ownPayloadField(objectPayload, "participantIdentity")) ??
    participant?.identity ??
    track?.participantIdentity;
  const participantSid = options.participantSid ??
    stringFromUnknown(ownPayloadField(objectPayload, "participantSid")) ??
    participant?.sid ??
    track?.participantSid;
  const mimeType = stringFromUnknown(ownPayloadField(objectPayload, "mimeType")) ??
    stringFromUnknown(ownPayloadField(objectPayload, "mime_type")) ??
    stringFromUnknown(ownPayloadField(objectPayload, "mediaType")) ??
    track?.mimeType;
  const final = booleanFromUnknown(ownPayloadField(objectPayload, "final"));
  const metadata = mergeRealtimeOptionalMetadata(
    options.frameMetadata,
    objectFromUnknown(ownPayloadField(objectPayload, "metadata")) as JsonObject | undefined
  );
  return {
    kind,
    ...(data !== undefined ? { data } : {}),
    ...(stringFromUnknown(ownPayloadField(objectPayload, "url")) !== undefined ? { url: stringFromUnknown(ownPayloadField(objectPayload, "url"))! } : {}),
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(track !== undefined ? { track } : {}),
    ...(participant !== undefined ? { participant } : {}),
    ...(participantIdentity !== undefined ? { participantIdentity } : {}),
    ...(participantSid !== undefined ? { participantSid } : {}),
    ...(numberFromUnknown(ownPayloadField(objectPayload, "sequence")) !== undefined ? { sequence: numberFromUnknown(ownPayloadField(objectPayload, "sequence"))! } : {}),
    ...(numberFromUnknown(ownPayloadField(objectPayload, "timestampMs")) !== undefined ? { timestampMs: numberFromUnknown(ownPayloadField(objectPayload, "timestampMs"))! } : {}),
    ...(numberFromUnknown(ownPayloadField(objectPayload, "durationMs")) !== undefined ? { durationMs: numberFromUnknown(ownPayloadField(objectPayload, "durationMs"))! } : {}),
    ...(final !== undefined ? { final } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function realtimeRoomMediaFrameFromTrackEvent(
  args: readonly unknown[],
  options: RealtimeRoomMediaTrackSubscriptionOptions,
  kind: RealtimeRoomMediaKind,
  ended = false
): RealtimeRoomMediaFrame {
  const payload = args[0];
  const objectPayload = objectFromUnknown(payload);
  const participant = options.participant ?? realtimeRoomParticipantFromUnknown(args[1]);
  const data = objectPayload === undefined
    ? realtimeRoomMediaPayloadFromUnknown(payload)
    : realtimeRoomMediaPayloadFromUnknown(ownPayloadField(objectPayload, "data") ?? ownPayloadField(objectPayload, "bytes") ?? ownPayloadField(objectPayload, "payload"));
  const mimeType = stringFromUnknown(ownPayloadField(objectPayload, "mimeType")) ??
    stringFromUnknown(ownPayloadField(objectPayload, "mime_type")) ??
    stringFromUnknown(ownPayloadField(objectPayload, "mediaType")) ??
    options.track.mimeType;
  const participantIdentity = options.participantIdentity ??
    stringFromUnknown(ownPayloadField(objectPayload, "participantIdentity")) ??
    participant?.identity ??
    options.track.participantIdentity;
  const participantSid = options.participantSid ??
    stringFromUnknown(ownPayloadField(objectPayload, "participantSid")) ??
    participant?.sid ??
    options.track.participantSid;
  const metadata = mergeRealtimeOptionalMetadata(
    options.frameMetadata,
    objectFromUnknown(ownPayloadField(objectPayload, "metadata")) as JsonObject | undefined
  );
  return {
    kind,
    ...(data !== undefined ? { data } : {}),
    ...(stringFromUnknown(ownPayloadField(objectPayload, "url")) !== undefined ? { url: stringFromUnknown(ownPayloadField(objectPayload, "url"))! } : {}),
    ...(mimeType !== undefined ? { mimeType } : {}),
    track: options.track,
    ...(participant !== undefined ? { participant } : {}),
    ...(participantIdentity !== undefined ? { participantIdentity } : {}),
    ...(participantSid !== undefined ? { participantSid } : {}),
    ...(numberFromUnknown(ownPayloadField(objectPayload, "sequence")) !== undefined ? { sequence: numberFromUnknown(ownPayloadField(objectPayload, "sequence"))! } : {}),
    ...(numberFromUnknown(ownPayloadField(objectPayload, "timestampMs")) !== undefined ? { timestampMs: numberFromUnknown(ownPayloadField(objectPayload, "timestampMs"))! } : {}),
    ...(numberFromUnknown(ownPayloadField(objectPayload, "durationMs")) !== undefined ? { durationMs: numberFromUnknown(ownPayloadField(objectPayload, "durationMs"))! } : {}),
    final: booleanFromUnknown(ownPayloadField(objectPayload, "final")) ?? ended,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function realtimeRoomMediaKindFromUnknown(value: unknown): RealtimeRoomMediaKind | undefined {
  return value === "audio" || value === "video" ? value : undefined;
}

function realtimeRoomMediaTrackFromUnknown(value: unknown): RealtimeRoomMediaTrackLike | undefined {
  const item = objectFromUnknown(value);
  if (item === undefined) {
    return undefined;
  }
  const track = {
    ...(stringFromUnknown(item.id) !== undefined ? { id: stringFromUnknown(item.id)! } : {}),
    ...(stringFromUnknown(item.sid) !== undefined ? { sid: stringFromUnknown(item.sid)! } : {}),
    ...(realtimeRoomMediaKindFromUnknown(item.kind) !== undefined ? { kind: realtimeRoomMediaKindFromUnknown(item.kind)! } : {}),
    ...(stringFromUnknown(item.source) !== undefined ? { source: stringFromUnknown(item.source)! } : {}),
    ...(stringFromUnknown(item.name) !== undefined ? { name: stringFromUnknown(item.name)! } : {}),
    ...(stringFromUnknown(item.mimeType) !== undefined ? { mimeType: stringFromUnknown(item.mimeType)! } : {}),
    ...(stringFromUnknown(item.participantIdentity) !== undefined ? { participantIdentity: stringFromUnknown(item.participantIdentity)! } : {}),
    ...(stringFromUnknown(item.participantSid) !== undefined ? { participantSid: stringFromUnknown(item.participantSid)! } : {}),
    ...(objectFromUnknown(item.metadata) !== undefined ? { metadata: objectFromUnknown(item.metadata) as JsonObject } : {})
  };
  return Object.keys(track).length > 0 ? track : undefined;
}

function realtimeRoomMediaFramePart(frame: RealtimeRoomMediaFrame, media: JsonObject): ContentPart {
  const data = realtimeRoomMediaPayloadData(frame.data);
  const mimeType = frame.mimeType ?? frame.track?.mimeType;
  if (data === undefined && frame.url === undefined) {
    throw new Error(`Realtime room ${frame.kind} media frame requires data or url.`);
  }
  return mediaPart(frame.kind, {
    ...(data !== undefined ? { data } : {}),
    ...(frame.url !== undefined ? { url: frame.url } : {}),
    ...(mimeType !== undefined ? { mimeType } : {}),
    metadata: { media }
  });
}

function realtimeRoomMediaFrameContext(frame: RealtimeRoomMediaFrame): RealtimeRoomDataReceivedContext {
  const context: {
    participant?: RealtimeRoomParticipantLike;
    participantIdentity?: string;
    participantSid?: string;
    kind?: string;
    metadata?: JsonObject;
  } = {
    kind: frame.kind
  };
  if (frame.participant !== undefined) {
    context.participant = frame.participant;
  }
  const participantIdentity = frame.participantIdentity ?? frame.track?.participantIdentity;
  if (participantIdentity !== undefined) {
    context.participantIdentity = participantIdentity;
  }
  const participantSid = frame.participantSid ?? frame.track?.participantSid;
  if (participantSid !== undefined) {
    context.participantSid = participantSid;
  }
  if (frame.metadata !== undefined) {
    context.metadata = frame.metadata;
  }
  return context;
}

function realtimeRoomMediaFrameMetadata(frame: RealtimeRoomMediaFrame): JsonObject {
  const track = realtimeRoomMediaTrackMetadata(frame.track);
  const participant = realtimeRoomMediaParticipantMetadata(frame);
  const mimeType = frame.mimeType ?? frame.track?.mimeType;
  return toJsonObject({
    kind: frame.kind,
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(track !== undefined ? { track } : {}),
    ...(participant !== undefined ? { participant } : {}),
    ...(frame.sequence !== undefined ? { sequence: frame.sequence } : {}),
    ...(frame.timestampMs !== undefined ? { timestampMs: frame.timestampMs } : {}),
    ...(frame.durationMs !== undefined ? { durationMs: frame.durationMs } : {}),
    ...(frame.final !== undefined ? { final: frame.final } : {}),
    ...(frame.metadata !== undefined ? { metadata: frame.metadata } : {})
  });
}

function realtimeRoomMediaTrackMetadata(track: RealtimeRoomMediaTrackLike | undefined): JsonObject | undefined {
  if (track === undefined) {
    return undefined;
  }
  const metadata = toJsonObject({
    ...(track.id !== undefined ? { id: track.id } : {}),
    ...(track.sid !== undefined ? { sid: track.sid } : {}),
    ...(track.kind !== undefined ? { kind: track.kind } : {}),
    ...(track.source !== undefined ? { source: track.source } : {}),
    ...(track.name !== undefined ? { name: track.name } : {}),
    ...(track.mimeType !== undefined ? { mimeType: track.mimeType } : {}),
    ...(track.participantIdentity !== undefined ? { participantIdentity: track.participantIdentity } : {}),
    ...(track.participantSid !== undefined ? { participantSid: track.participantSid } : {}),
    ...(track.metadata !== undefined ? { metadata: track.metadata } : {})
  });
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function realtimeRoomMediaParticipantMetadata(frame: RealtimeRoomMediaFrame): JsonObject | undefined {
  const participant = frame.participant;
  const identity = frame.participantIdentity ?? frame.track?.participantIdentity ?? participant?.identity;
  const sid = frame.participantSid ?? frame.track?.participantSid ?? participant?.sid;
  const metadata = toJsonObject({
    ...(identity !== undefined ? { identity } : {}),
    ...(sid !== undefined ? { sid } : {}),
    ...(participant?.name !== undefined ? { name: participant.name } : {})
  });
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function realtimeRoomMediaPayloadData(data: RealtimeRoomMediaPayload | undefined): string | undefined {
  if (data === undefined) {
    return undefined;
  }
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return base64EncodeBytes(new Uint8Array(data));
  }
  return base64EncodeBytes(data);
}

function realtimeRoomMediaPayloadFromUnknown(value: unknown): RealtimeRoomMediaPayload | undefined {
  if (typeof value === "string" || value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return value;
  }
  return undefined;
}

function attachRealtimeListener(
  target: RealtimeRoomMediaTrackEmitterLike,
  event: string,
  listener: (...args: unknown[]) => unknown
): () => void {
  if (typeof target.on === "function") {
    target.on(event, listener);
    return () => {
      target.off?.(event, listener);
    };
  }
  if (typeof target.addEventListener === "function") {
    target.addEventListener(event, listener);
    return () => {
      target.removeEventListener?.(event, listener);
    };
  }
  throw new Error(`Realtime media track does not support ${event} listeners.`);
}

function base64EncodeBytes(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let encoded = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    const chunk = (first << 16) | (second << 8) | third;
    encoded += alphabet[(chunk >> 18) & 63];
    encoded += alphabet[(chunk >> 12) & 63];
    encoded += index + 1 < bytes.length ? alphabet[(chunk >> 6) & 63] : "=";
    encoded += index + 2 < bytes.length ? alphabet[chunk & 63] : "=";
  }
  return encoded;
}

function base64DecodeBytes(value: string): Uint8Array {
  const normalized = value.replace(/\s+/g, "");
  if (normalized.length % 4 !== 0) {
    throw new Error("Base64 media frame data length must be a multiple of 4.");
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes: number[] = [];
  for (let index = 0; index < normalized.length; index += 4) {
    const first = base64Value(normalized[index], alphabet);
    const second = base64Value(normalized[index + 1], alphabet);
    const thirdChar = normalized[index + 2];
    const fourthChar = normalized[index + 3];
    const third = thirdChar === "=" ? 0 : base64Value(thirdChar, alphabet);
    const fourth = fourthChar === "=" ? 0 : base64Value(fourthChar, alphabet);
    const chunk = (first << 18) | (second << 12) | (third << 6) | fourth;
    bytes.push((chunk >> 16) & 255);
    if (thirdChar !== "=") {
      bytes.push((chunk >> 8) & 255);
    }
    if (fourthChar !== "=") {
      bytes.push(chunk & 255);
    }
  }
  return new Uint8Array(bytes);
}

function base64Value(value: string | undefined, alphabet: string): number {
  if (value === undefined) {
    throw new Error("Invalid base64 media frame data.");
  }
  const index = alphabet.indexOf(value);
  if (index < 0) {
    throw new Error("Invalid base64 media frame data.");
  }
  return index;
}

function realtimeInputFromDataChannelCommand(command: RealtimeDataChannelCommand): RealtimeInput {
  const value = command.input ?? command.content ?? command.part ?? command.parts;
  if (value === undefined) {
    throw new Error("Realtime input.append requires input, content, part, or parts.");
  }
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    const parts = value.map((part) => realtimeContentPartFromJson(part));
    if (!parts.length) {
      throw new Error("Realtime input.append parts must not be empty.");
    }
    return parts;
  }
  if (isJsonObject(value)) {
    return realtimeContentPartFromJson(value);
  }
  throw new Error("Realtime input.append payload must be text or a content part.");
}

function realtimeContentPartFromJson(value: unknown): ContentPart {
  if (!isJsonObject(value)) {
    throw new Error("Realtime content part must be an object.");
  }
  const type = stringValue(value.type);
  const mimeType = stringValue(value.mimeType);
  const metadata = objectValue(value.metadata);
  if (type === "text") {
    const text = stringValue(value.text);
    if (text === undefined) {
      throw new Error("Realtime text part requires text.");
    }
    return textPart(text, metadata);
  }
  if (type === "event") {
    const name = stringValue(value.name);
    const payload = objectValue(value.payload);
    if (name === undefined || payload === undefined) {
      throw new Error("Realtime event part requires name and object payload.");
    }
    return eventPart(name, payload, metadata);
  }
  if (type === "image" || type === "audio" || type === "video" || type === "file") {
    const data = stringValue(value.data);
    const url = stringValue(value.url);
    if (data === undefined && url === undefined) {
      throw new Error(`Realtime ${type} part requires data or url.`);
    }
    return mediaPart(type, {
      ...(data !== undefined ? { data } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
      ...(metadata !== undefined ? { metadata } : {})
    });
  }
  throw new Error(`Unsupported realtime content part type: ${type ?? "unknown"}.`);
}

function realtimeAppendSource(value: string | undefined): NonNullable<RealtimeAppendOptions["source"]> {
  return value === "system" || value === "transport" || value === "frontend" || value === "user"
    ? value
    : "transport";
}

function realtimeInterruptSource(value: string | undefined): NonNullable<RealtimeInterruptOptions["source"]> {
  return value === "user" || value === "system" || value === "transport" || value === "manual"
    ? value
    : "transport";
}

function mergeRealtimeCommandMetadata(commandMetadata: JsonObject | undefined, transportMetadata: JsonObject): JsonObject {
  return {
    ...(commandMetadata ?? {}),
    transport: transportMetadata
  };
}

function mergeRealtimeOptionalMetadata(
  base: JsonObject | undefined,
  overlay: JsonObject | undefined
): JsonObject | undefined {
  if (base === undefined && overlay === undefined) {
    return undefined;
  }
  return toJsonObject({
    ...(base ?? {}),
    ...(overlay ?? {})
  });
}

function realtimeRoomCommandMetadata(topic: string | undefined, context: RealtimeRoomDataReceivedContext): JsonObject {
  const participantIdentity = context.participantIdentity ?? context.participant?.identity;
  const participantSid = context.participantSid ?? context.participant?.sid;
  return toJsonObject({
    provider: "omega-room",
    ...(topic !== undefined ? { adapterTopic: topic } : {}),
    ...(context.topic !== undefined ? { topic: context.topic } : {}),
    ...(context.kind !== undefined ? { kind: context.kind } : {}),
    participant: {
      ...(participantIdentity !== undefined ? { identity: participantIdentity } : {}),
      ...(participantSid !== undefined ? { sid: participantSid } : {}),
      ...(context.participant?.name !== undefined ? { name: context.participant.name } : {})
    },
    ...(context.metadata !== undefined ? { metadata: context.metadata } : {})
  });
}

function realtimeRoomPublishOptions(
  topic: string | undefined,
  options: RealtimeRoomDataChannelPublishOptions,
  destinations: readonly string[] | undefined
): RealtimeRoomDataChannelPublishOptions {
  const publishTopic = options.topic ?? topic; // Destinations go out in both SDK spellings: livekit-client reads destinationIdentities, @livekit/rtc-node only destination_identities.
  return {
    reliable: options.reliable ?? true,
    ...(publishTopic !== undefined ? { topic: publishTopic } : {}),
    ...(destinations !== undefined ? { destinationIdentities: [...destinations], destination_identities: [...destinations] } : {})
  };
}

function encodeRealtimeWireJson(value: JsonObject): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function parseRealtimeWireJson(payload: RealtimeWireData): JsonObject {
  const text = typeof payload === "string" ? payload : new TextDecoder().decode(payload);
  const parsed = JSON.parse(text) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("Realtime data-channel payload must decode to a JSON object.");
  }
  return parsed;
}

function realtimeRequestIdFromWireData(payload: RealtimeWireData): string | undefined {
  try {
    const value = parseRealtimeWireJson(payload);
    const command = objectFromUnknown(value.command) ?? objectFromUnknown(value);
    return stringFromUnknown(command?.id);
  } catch {
    return undefined;
  }
}

function realtimeWireDataFromUnknown(value: unknown): RealtimeWireData {
  return value instanceof Uint8Array ? value : String(value ?? "");
}

function realtimeRoomParticipantFromUnknown(value: unknown): RealtimeRoomParticipantLike | undefined {
  if (!isJsonObject(value)) {
    return undefined;
  }
  const identity = stringFromUnknown(value.identity);
  const sid = stringFromUnknown(value.sid);
  const name = stringFromUnknown(value.name);
  const metadata = stringFromUnknown(value.metadata);
  return {
    ...(identity !== undefined ? { identity } : {}),
    ...(sid !== undefined ? { sid } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function objectFromUnknown(value: unknown): Record<string, unknown> | undefined {
  return value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array) &&
    !(value instanceof ArrayBuffer)
    ? value as Record<string, unknown>
    : undefined;
}

function stringFromUnknown(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberFromUnknown(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanFromUnknown(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function isRealtimeDataChannelCommandKind(value: unknown): value is RealtimeDataChannelCommandKind {
  return value === "realtime.session.start" ||
    value === "realtime.input.append" ||
    value === "realtime.input.clear" ||
    value === "realtime.turn.signal" ||
    value === "realtime.transport.stats" ||
    value === "realtime.turn.commit" ||
    value === "realtime.response.interrupt" ||
    value === "realtime.replay.get" ||
    value === "realtime.session.close";
}

function isRealtimeDataChannelOutgoingKind(value: unknown): value is RealtimeDataChannelOutgoingKind {
  return value === "realtime.command.ack" ||
    value === "realtime.command.error" ||
    value === "realtime.event" ||
    value === "realtime.turn.result" ||
    value === "realtime.replay.result";
}

function realtimeTransportStatsFromDataChannelCommand(command: RealtimeDataChannelCommand): RealtimeTransportStatsSnapshot[] {
  const value = command.transportStats ?? command.stats;
  if (value === undefined) {
    throw new Error("Realtime transport.stats requires transportStats or stats.");
  }
  const values = Array.isArray(value) ? value : [value];
  if (!values.length) {
    throw new Error("Realtime transport.stats payload must not be empty.");
  }
  return values.map((item) => {
    if (!isJsonObject(item)) {
      throw new Error("Realtime transport.stats snapshots must be objects.");
    }
    return toJsonObject(item) as unknown as RealtimeTransportStatsSnapshot;
  });
}

function normalizeRealtimeTransportStatsWindowSize(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_REALTIME_TRANSPORT_STATS_WINDOW_SIZE;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error("Realtime transportStatsWindowSize must be a positive integer.");
  }
  return value;
}

function realtimeTurnSignalFromDataChannelCommand(command: RealtimeDataChannelCommand): RealtimeTurnSignal {
  const raw = objectValue(command.signal);
  const kind = realtimeTurnSignalKindFromUnknown(raw?.kind ?? command.signalKind);
  if (kind === undefined) {
    throw new Error("Realtime turn.signal requires signal.kind or signalKind.");
  }
  const source = stringValue(raw?.source) ?? command.source;
  const text = stringValue(raw?.text) ?? command.text;
  const timestampMs = numberValue(raw?.timestampMs) ?? command.timestampMs;
  const probability = numberValue(raw?.probability) ?? command.probability;
  const audioLevel = numberValue(raw?.audioLevel) ?? command.audioLevel;
  const durationMs = numberValue(raw?.durationMs) ?? command.durationMs;
  const final = booleanValue(raw?.final) ?? command.final;
  const metadata = objectValue(raw?.metadata) ?? command.metadata;
  return {
    kind,
    ...(timestampMs !== undefined ? { timestampMs } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(probability !== undefined ? { probability } : {}),
    ...(audioLevel !== undefined ? { audioLevel } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(final !== undefined ? { final } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function realtimeTurnSignalKindFromUnknown(value: unknown): RealtimeTurnSignalKind | undefined {
  return value === "speech" ||
    value === "silence" ||
    value === "audio_level" ||
    value === "transcript.partial" ||
    value === "transcript.final" ||
    value === "manual.commit" ||
    value === "interruption" ||
    value === "custom"
    ? value
    : undefined;
}

function realtimeTurnResultToJson(result: RealtimeTurnResult, toolResults: RealtimeTurnResultToolResults = "summary"): JsonObject {
  return {
    turnId: result.turnId,
    turnIndex: result.turnIndex,
    interrupted: result.interrupted,
    output: realtimeRunOutputToJson(result.output, toolResults)
  };
}

function realtimeRunOutputToJson(output: RunOutput, toolResults: RealtimeTurnResultToolResults): JsonObject {
  return toJsonObject({
    id: output.id,
    agentId: output.agentId,
    sessionId: output.sessionId,
    traceId: output.traceId,
    content: output.content,
    metadata: output.metadata,
    ...(toolResults === "none" ? {} : {
      toolResults: (output.toolResults ?? []).map((entry) => ({
        id: entry.id,
        name: entry.name,
        ok: entry.ok,
        ...(entry.error !== undefined ? { error: redactSecretsInText(entry.error) } : {}),
        ...(toolResults === "full" ? { content: entry.content } : {})
      }))
    })
  });
}

function normalizeInput(input: RealtimeInput): ContentPart[] {
  if (typeof input === "string") {
    return [textPart(input)];
  }
  if (isContentPartArray(input)) {
    return [...input];
  }
  return [input];
}

function summarizeContent(content: string | ContentPart[]): JsonObject {
  if (typeof content === "string") {
    return {
      type: "text",
      length: content.length
    };
  }
  return {
    type: "parts",
    count: content.length,
    parts: content.map((part) => summarizePart(part))
  };
}

function summarizePart(part: ContentPart): JsonObject {
  if (part.type === "text") {
    return {
      type: "text",
      length: part.text.length,
      ...(part.mimeType !== undefined ? { mimeType: part.mimeType } : {}),
      ...(part.metadata !== undefined ? { metadata: part.metadata } : {})
    };
  }

  if (part.type === "event") {
    return {
      type: "event",
      name: part.name,
      payloadKeys: Object.keys(part.payload),
      ...(part.mimeType !== undefined ? { mimeType: part.mimeType } : {}),
      ...(part.metadata !== undefined ? { metadata: part.metadata } : {})
    };
  }

  if (part.type === "search_result") {
    return {
      type: part.type,
      source: part.source,
      title: part.title,
      ...(part.metadata !== undefined ? { metadata: part.metadata } : {})
    };
  }

  return {
    type: part.type,
    hasData: part.data !== undefined,
    hasUrl: part.url !== undefined,
    ...(part.url !== undefined ? { url: part.url } : {}),
    ...(part.mimeType !== undefined ? { mimeType: part.mimeType } : {}),
    ...(part.metadata !== undefined ? { metadata: part.metadata } : {})
  };
}

function toJsonObject(value: unknown): JsonObject {
  const parsed = JSON.parse(JSON.stringify(value ?? {})) as unknown;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as JsonObject) : {};
}

function isRealtimeEventStore(sink: RealtimeEventSink): sink is RealtimeEventStore {
  return "list" in sink && typeof sink.list === "function";
}

function isContentPartArray(input: RealtimeInput): input is readonly ContentPart[] {
  return Array.isArray(input);
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberValue(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function booleanValue(value: JsonValue | undefined): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function objectValue(value: JsonValue | undefined): JsonObject | undefined {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function objectArrayValue(value: JsonValue | undefined): JsonObject[] {
  return Array.isArray(value) ? value.filter(isJsonObject) : [];
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { redactSecretsInText } from "./secret-redaction.js";
import { ownField } from "./own-fields.js";
import { maskedEventErrorText } from "./known-value-error-text.js";

/** An own property of a payload object, read as `ownField` reads it (no inherited value, no `get` trap); undefined when there is no object. */
function ownPayloadField(payload: object | undefined, key: string): unknown {
  return payload === undefined ? undefined : ownField(payload, key);
}
