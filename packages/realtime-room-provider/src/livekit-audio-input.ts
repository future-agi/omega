/**
 * LiveKit audio in: turn the PCM frames of a participant's audio track into Omega realtime media
 * frames, one per utterance.
 *
 * An energy-based voice-activity detector splits the stream into utterances: speech starts when a
 * frame is louder than `thresholdDbfs`, and ends after `endSilenceMs` of quieter frames. Each
 * utterance is yielded as ONE `RealtimeRoomMediaFrame`: the whole utterance as a WAV file, marked
 * `final`. One frame, not one per 10 ms of audio, because the runtime transcribes each audio part of
 * a turn on its own: with `commitOnFinalFrame`, each committed turn is then one whole utterance and
 * one speech-to-text call.
 *
 * Nothing here imports `@livekit/rtc-node`: the input is any async iterable of frames shaped like its
 * `AudioFrame`, and an rtc-node `AudioStream` is one.
 */
import type { JsonObject, RealtimeRoomMediaFrame, RealtimeRoomMediaTrackLike } from "@omega/core";

import { encodeWav, frameLevelDbfs, resamplePcm16, toMonoPcm16 } from "./pcm.js";

/** The fields of rtc-node's `AudioFrame` the detector reads: interleaved 16-bit samples. */
export interface LiveKitAudioFrameLike {
  readonly data: Int16Array;
  readonly sampleRate: number;
  readonly channels: number;
  readonly samplesPerChannel: number;
}

/** Thresholds of the energy-based voice-activity detector. */
export interface LiveKitVoiceActivityOptions {
  /** A frame at least this loud (RMS, in dBFS) is speech. @default -45 */
  readonly thresholdDbfs?: number;
  /** Speech shorter than this, in total, is noise: the utterance is dropped. @default 200 */
  readonly minSpeechMs?: number;
  /** This much quiet after speech ends the utterance. @default 700 */
  readonly endSilenceMs?: number;
  /** Audio kept from before the first loud frame, so the first syllable is not cut. @default 300 */
  readonly preRollMs?: number;
  /** An utterance this long ends even while the speaker goes on. @default 30000 */
  readonly maxUtteranceMs?: number;
}

/** Why an utterance ended. */
export type LiveKitUtteranceEnd = "silence" | "max_length" | "stream_end";

/** One utterance the detector found: mono samples and what it measured. */
export interface LiveKitUtterance {
  readonly samples: Int16Array;
  readonly sampleRate: number;
  /** Milliseconds from the first frame of the stream to the first frame of the utterance (pre-roll included). */
  readonly startMs: number;
  readonly durationMs: number;
  /** How much of it was louder than the threshold. */
  readonly speechMs: number;
  /** The loudest frame's level, in dBFS. */
  readonly peakDbfs: number;
  readonly endedBy: LiveKitUtteranceEnd;
}

/** Feed frames in order; `push` returns an utterance when one ends, `flush` ends the one in progress. */
export interface LiveKitUtteranceDetector {
  push(frame: LiveKitAudioFrameLike): LiveKitUtterance | undefined;
  flush(): LiveKitUtterance | undefined;
}

export interface LiveKitAudioTrackOptions extends LiveKitVoiceActivityOptions {
  /** The speaker's identity, set on every frame so the adapter knows who spoke. */
  readonly participantIdentity?: string;
  readonly participantSid?: string;
  /** The track, recorded on every frame. `kind` is always `audio`. */
  readonly track?: RealtimeRoomMediaTrackLike;
  /** Merged into each frame's metadata, beside the detector's `vad` record. */
  readonly metadata?: JsonObject;
  /** Stops reading: the utterance in progress is dropped. */
  readonly signal?: AbortSignal;
}

export const DEFAULT_LIVEKIT_VOICE_ACTIVITY: Required<LiveKitVoiceActivityOptions> = {
  thresholdDbfs: -45,
  minSpeechMs: 200,
  endSilenceMs: 700,
  preRollMs: 300,
  maxUtteranceMs: 30_000
};

/** The voice-activity detector on its own, for frames from any source. Mono, at the first frame's rate. */
export function createLiveKitUtteranceDetector(options: LiveKitVoiceActivityOptions = {}): LiveKitUtteranceDetector {
  const settings = voiceActivitySettings(options);
  let sampleRate: number | undefined;
  let clockMs = 0;
  let preRoll: { readonly samples: Int16Array; readonly startMs: number; readonly durationMs: number }[] = [];
  let preRollMs = 0;
  let speaking: {
    chunks: Int16Array[];
    startMs: number;
    durationMs: number;
    speechMs: number;
    silenceMs: number;
    peakDbfs: number;
  } | undefined;

  const finish = (endedBy: LiveKitUtteranceEnd): LiveKitUtterance | undefined => {
    const current = speaking;
    speaking = undefined;
    preRoll = [];
    preRollMs = 0;
    if (current === undefined || sampleRate === undefined || current.speechMs < settings.minSpeechMs) {
      return undefined;
    }
    return {
      samples: concat(current.chunks),
      sampleRate,
      startMs: current.startMs,
      durationMs: current.durationMs,
      speechMs: current.speechMs,
      peakDbfs: current.peakDbfs,
      endedBy
    };
  };

  return {
    push(frame) {
      sampleRate ??= frame.sampleRate;
      const mono = toMonoPcm16(frame.data.subarray(0, frame.samplesPerChannel * frame.channels), frame.channels);
      const samples = frame.sampleRate === sampleRate ? mono : resamplePcm16(mono, frame.sampleRate, sampleRate);
      const durationMs = (samples.length / sampleRate) * 1000;
      const level = frameLevelDbfs(samples);
      const loud = level >= settings.thresholdDbfs;
      const startMs = clockMs;
      clockMs += durationMs;

      if (speaking === undefined) {
        if (!loud) {
          preRoll.push({ samples, startMs, durationMs });
          preRollMs += durationMs;
          while (preRoll.length > 0 && preRollMs - (preRoll[0]?.durationMs ?? 0) >= settings.preRollMs) {
            preRollMs -= preRoll.shift()?.durationMs ?? 0;
          }
          return undefined;
        }
        speaking = {
          chunks: [...preRoll.map((chunk) => chunk.samples), samples],
          startMs: preRoll[0]?.startMs ?? startMs,
          durationMs: preRollMs + durationMs,
          speechMs: durationMs,
          silenceMs: 0,
          peakDbfs: level
        };
        preRoll = [];
        preRollMs = 0;
      } else {
        speaking.chunks.push(samples);
        speaking.durationMs += durationMs;
        speaking.peakDbfs = Math.max(speaking.peakDbfs, level);
        if (loud) {
          speaking.speechMs += durationMs;
          speaking.silenceMs = 0;
        } else {
          speaking.silenceMs += durationMs;
        }
      }
      if (speaking.silenceMs >= settings.endSilenceMs) {
        return finish("silence");
      }
      if (speaking.durationMs >= settings.maxUtteranceMs) {
        return finish("max_length");
      }
      return undefined;
    },
    flush() {
      return finish("stream_end");
    }
  };
}

/**
 * Read a LiveKit audio stream and yield one final WAV media frame per utterance. Pass the result to
 * `adapter.subscribeMediaFrameSource({ frames, kind: "audio", commitOnFinalFrame: true })`. When the
 * stream ends mid-utterance, what was heard is yielded if it has `minSpeechMs` of speech.
 */
export async function* fromLiveKitAudioTrack(
  frames: AsyncIterable<LiveKitAudioFrameLike>,
  options: LiveKitAudioTrackOptions = {}
): AsyncGenerator<RealtimeRoomMediaFrame, void, undefined> {
  const detector = createLiveKitUtteranceDetector(options);
  const thresholdDbfs = options.thresholdDbfs ?? DEFAULT_LIVEKIT_VOICE_ACTIVITY.thresholdDbfs;
  let sequence = 0;
  const toFrame = (utterance: LiveKitUtterance): RealtimeRoomMediaFrame => {
    sequence += 1;
    return {
      kind: "audio",
      data: encodeWav(utterance.samples, utterance.sampleRate),
      mimeType: "audio/wav",
      final: true,
      sequence,
      timestampMs: Math.round(utterance.startMs),
      durationMs: Math.round(utterance.durationMs),
      ...(options.track !== undefined ? { track: { ...options.track, kind: "audio" as const } } : {}),
      ...(options.participantIdentity !== undefined ? { participantIdentity: options.participantIdentity } : {}),
      ...(options.participantSid !== undefined ? { participantSid: options.participantSid } : {}),
      metadata: {
        ...(options.metadata ?? {}),
        vad: {
          speechMs: Math.round(utterance.speechMs),
          peakDbfs: Math.round(utterance.peakDbfs * 10) / 10,
          thresholdDbfs,
          sampleRate: utterance.sampleRate,
          endedBy: utterance.endedBy
        }
      }
    };
  };
  for await (const frame of frames) {
    if (options.signal?.aborted === true) {
      return;
    }
    const utterance = detector.push(frame);
    if (utterance !== undefined) {
      yield toFrame(utterance);
    }
  }
  if (options.signal?.aborted === true) {
    return;
  }
  const last = detector.flush();
  if (last !== undefined) {
    yield toFrame(last);
  }
}

function concat(chunks: readonly Int16Array[]): Int16Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const joined = new Int16Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

function voiceActivitySettings(options: LiveKitVoiceActivityOptions): Required<LiveKitVoiceActivityOptions> {
  const settings = { ...DEFAULT_LIVEKIT_VOICE_ACTIVITY };
  for (const key of Object.keys(DEFAULT_LIVEKIT_VOICE_ACTIVITY) as (keyof LiveKitVoiceActivityOptions)[]) {
    const value = options[key];
    if (value !== undefined) {
      if (!Number.isFinite(value) || (key !== "thresholdDbfs" && value < 0)) {
        throw new Error(`LiveKit voice activity: ${key} must be a finite number${key === "thresholdDbfs" ? "" : " of 0 or more"}, got ${value}.`);
      }
      settings[key] = value;
    }
  }
  return settings;
}
