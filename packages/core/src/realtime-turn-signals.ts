/**
 * The realtime turn detector on its own: `evaluateRealtimeTurnSignal` and its types, with no runtime
 * dependency, so a browser or edge worker can decide turns locally. It behaves exactly like the copy
 * `OmegaRealtimeSession` uses.
 */

import type { JsonObject } from "./types.js";

/** A realtime session's status, as the turn detector sees it. */
export type RealtimeTurnSignalSessionStatus = "idle" | "active" | "responding" | "interrupted" | "closed";
/** How turns end. See `RealtimeTurnDetectionOptions.mode`. */
export type RealtimeTurnDetectionMode = "manual" | "vad" | "stt" | "realtime_llm" | "custom";
/**
 * How interruptions are detected. Recorded with the session and passed to each turn's run metadata; the
 * built-in turn detector does not read it.
 */
export type RealtimeInterruptionMode = "manual" | "vad" | "adaptive" | "realtime_llm";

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

/** Whether speech during a response interrupts it. Only `enabled` changes behaviour. */
export interface RealtimeTurnSignalInterruptionOptions {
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

/** The turn handling settings the turn detector reads. */
export interface RealtimeTurnSignalHandlingOptions {
  /** Turn detection settings. Defaults to `manual` mode. */
  readonly turnDetection?: RealtimeTurnDetectionOptions;
  /** Interruption settings. */
  readonly interruption?: RealtimeTurnSignalInterruptionOptions;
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
  readonly status?: RealtimeTurnSignalSessionStatus;
  /** Input parts waiting to be committed. With none, nothing commits. */
  readonly pendingInputCount?: number;
  /** Whether a response is running. While one runs, turns do not commit but may be interrupted. */
  readonly activeResponse?: boolean;
  /** The session's turn handling options. */
  readonly turnHandling?: RealtimeTurnSignalHandlingOptions;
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

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}
