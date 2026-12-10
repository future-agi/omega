/**
 * Buffer small audio frames, such as the 20 ms PCM frames a microphone track delivers, into whole
 * utterances, and transcribe each utterance once instead of each frame on its own.
 *
 * An utterance ends on a frame marked `final`, on silence after speech, at `maxUtteranceMs`, or when
 * you call `commit()`. With a `pcm` format the buffer measures each frame's loudness to find the
 * silence, and wraps the joined samples in a WAV header so a speech-to-text service can decode them;
 * without one it joins the frames' bytes and only a final frame, `commit()` or `maxUtteranceMs` (from
 * the frames' `durationMs`) end an utterance.
 */
import type { OmegaSpeechAudioInput, OmegaSpeechProvider, OmegaSpeechTranscribeInput } from "./speech.js";
import {
  concatBytes,
  encodeOmegaPcmWav,
  omegaPcmBytesPerSecond,
  resolveOmegaPcmAudioFormat,
  type OmegaPcmAudioFormat
} from "./speech-wav.js";

/** How an audio stream is cut into utterances. Shared by the utterance buffer and the buffered speech provider. */
export interface OmegaUtteranceSegmentationOptions {
  /**
   * The format of the raw PCM frames. When set, silence is measured (16-bit PCM only) and each
   * utterance is sent as one WAV file (`audio/wav`, `utterance.wav`). When absent, frames are joined
   * as bytes, which suits raw or headerless streams only, and silence is not detected.
   */
  readonly pcm?: OmegaPcmAudioFormat;
  /**
   * Silence after speech, in milliseconds, that ends an utterance. 0 turns silence detection off:
   * then only a final frame, `commit()` or `maxUtteranceMs` ends one.
   *
   * @default 480
   */
  readonly minSilenceMs?: number;
  /**
   * Speech, in milliseconds, that must come before silence can end an utterance. Less than this,
   * followed by `minSilenceMs` of silence, is a click or a breath and is dropped.
   *
   * @default 160
   */
  readonly minSpeechMs?: number;
  /**
   * The loudness, as the RMS of the samples from 0 to 1 of full scale, at or below which a frame is
   * silence. 0.01 is about -40 dBFS.
   *
   * @default 0.01
   */
  readonly silenceThreshold?: number;
  /**
   * An utterance this long, in milliseconds, is committed even while the speaker goes on. 0 turns the
   * limit off.
   *
   * @default 30000
   */
  readonly maxUtteranceMs?: number;
}

/** Options for `createOmegaUtteranceBuffer`. */
export interface OmegaUtteranceBufferOptions extends OmegaUtteranceSegmentationOptions {
  /** When set, each committed utterance is transcribed once with this provider. */
  readonly speech?: OmegaSpeechProvider;
  /**
   * Transcription settings for each utterance (model, language, prompt). With `pcm`, the file name and
   * media type are the WAV file's; without it, set `filename` and `mimeType` to the frames' format.
   */
  readonly transcribe?: Omit<OmegaSpeechTranscribeInput, "audio" | "signal">;
  /** Passed to each transcription; once it fires, `append` and `commit` reject with its reason. */
  readonly signal?: AbortSignal;
}

/** What ended an utterance. `end` is the end of a stream given to `segmentOmegaUtterances`. */
export type OmegaUtteranceCommitReason = "final" | "silence" | "max_duration" | "commit" | "end";

/** One committed utterance. */
export interface OmegaUtterance {
  /** The utterance's audio: one WAV file with `pcm`, otherwise the frames' bytes joined. */
  readonly audio: Uint8Array;
  /** `audio/wav` with `pcm`; otherwise the `transcribe.mimeType` you set, if any. */
  readonly mimeType?: string;
  /** `utterance.wav` with `pcm`; otherwise the `transcribe.filename` you set, if any. */
  readonly filename?: string;
  readonly frameCount: number;
  /** From the bytes with `pcm`; otherwise the sum of the frames' `durationMs`, when every frame had one. */
  readonly durationMs?: number;
  readonly reason: OmegaUtteranceCommitReason;
  /** The transcript, when the buffer has a `speech` provider. */
  readonly transcript?: string;
}

/** What one frame says about itself. */
export interface OmegaUtteranceFrameInfo {
  /** The last frame of the utterance: commit after it. */
  readonly final?: boolean;
  /** The frame's length in milliseconds. Read only without `pcm`, which measures it from the bytes. */
  readonly durationMs?: number;
}

/** A buffer made by `createOmegaUtteranceBuffer`. */
export interface OmegaUtteranceBuffer {
  /**
   * Add one frame. Resolves with the utterance it completes (transcribed, when the buffer has a
   * `speech` provider), or `undefined`. Frames are buffered in call order even when you do not await.
   */
  append(audio: OmegaSpeechAudioInput, frame?: OmegaUtteranceFrameInfo): Promise<OmegaUtterance | undefined>;
  /**
   * Commit what is buffered now. Resolves with `undefined` when nothing is, or when silence is
   * measured and what is buffered is only silence; that silence is dropped.
   */
  commit(): Promise<OmegaUtterance | undefined>;
  /** Drop what is buffered, as when the speaker is cut off. */
  clear(): void;
  /** What is buffered now. */
  readonly pending: { readonly frameCount: number; readonly byteLength: number; readonly durationMs: number };
}

/** The lead-in kept before speech starts, so the first syllable is not cut off. */
const LEAD_IN_MS = 200;

interface Frame {
  readonly bytes: Uint8Array;
  readonly durationMs: number | undefined;
}

interface Snapshot {
  readonly frames: readonly Frame[];
  readonly reason: OmegaUtteranceCommitReason;
}

/** The silence-and-length state machine both the buffer and the stream segmenter run. */
class UtteranceCutter {
  private frames: Frame[] = [];
  private totalMs = 0;
  private totalBytes = 0;
  private speechMs = 0;
  private silenceMs = 0;
  private readonly format: Required<OmegaPcmAudioFormat> | undefined;
  private readonly minSilenceMs: number;
  private readonly minSpeechMs: number;
  private readonly threshold: number;
  private readonly maxMs: number;

  constructor(options: OmegaUtteranceSegmentationOptions) {
    this.format = options.pcm !== undefined ? resolveOmegaPcmAudioFormat(options.pcm) : undefined;
    this.minSilenceMs = nonNegative("minSilenceMs", options.minSilenceMs ?? 480);
    this.minSpeechMs = nonNegative("minSpeechMs", options.minSpeechMs ?? 160);
    this.threshold = nonNegative("silenceThreshold", options.silenceThreshold ?? 0.01);
    if (this.threshold > 1) throw new RangeError(`Utterance buffer: silenceThreshold must be from 0 to 1 (got ${this.threshold}).`);
    this.maxMs = nonNegative("maxUtteranceMs", options.maxUtteranceMs ?? 30_000);
  }

  get pcm(): Required<OmegaPcmAudioFormat> | undefined {
    return this.format;
  }

  get pending() {
    return { frameCount: this.frames.length, byteLength: this.totalBytes, durationMs: this.totalMs };
  }

  push(bytes: Uint8Array, info: OmegaUtteranceFrameInfo): Snapshot | undefined {
    const durationMs = this.format !== undefined ? (bytes.byteLength / omegaPcmBytesPerSecond(this.format)) * 1000 : info.durationMs;
    this.frames.push({ bytes, durationMs });
    this.totalMs += durationMs ?? 0;
    this.totalBytes += bytes.byteLength;
    const detecting = this.detecting;
    const silent = detecting && pcm16Rms(bytes) <= this.threshold;
    if (silent) {
      this.silenceMs += durationMs ?? 0;
    } else {
      this.speechMs += durationMs ?? 0;
      this.silenceMs = 0;
    }
    if (info.final === true) return this.take("final");
    if (this.maxMs > 0 && this.speechMs > 0 && this.totalMs >= this.maxMs) return this.take("max_duration");
    if (!detecting) return undefined;
    if (this.speechMs === 0) {
      this.trimToLeadIn();
    } else if (this.silenceMs >= this.minSilenceMs) {
      if (this.speechMs >= this.minSpeechMs) return this.take("silence");
      this.trimToLeadIn();
      this.speechMs = 0;
      this.silenceMs = 0;
    }
    return undefined;
  }

  /** Whether frames are measured for silence: 16-bit PCM with `minSilenceMs` above 0. */
  private get detecting(): boolean {
    return this.format !== undefined && this.format.bitsPerSample === 16 && this.minSilenceMs > 0;
  }

  /**
   * Cut the utterance. When silence is measured and nobody has spoken since the last cut, what is
   * held is lead-in silence: it is dropped, not transcribed, so a stream that ends in silence or a
   * commit on a quiet microphone makes no request.
   */
  take(reason: OmegaUtteranceCommitReason): Snapshot | undefined {
    if (this.frames.length === 0) return undefined;
    if (this.detecting && this.speechMs === 0) {
      this.clear();
      return undefined;
    }
    const frames = this.frames;
    this.clear();
    return { frames, reason };
  }

  clear(): void {
    this.frames = [];
    this.totalMs = 0;
    this.totalBytes = 0;
    this.speechMs = 0;
    this.silenceMs = 0;
  }

  private trimToLeadIn(): void {
    while (this.frames.length > 1 && this.totalMs > LEAD_IN_MS) {
      const dropped = this.frames.shift()!;
      this.totalMs -= dropped.durationMs ?? 0;
      this.totalBytes -= dropped.bytes.byteLength;
    }
  }
}

function utteranceOf(snapshot: Snapshot, format: Required<OmegaPcmAudioFormat> | undefined, transcribe: OmegaUtteranceBufferOptions["transcribe"]): OmegaUtterance {
  const joined = concatBytes(snapshot.frames.map((frame) => frame.bytes));
  const durations = snapshot.frames.map((frame) => frame.durationMs);
  const durationMs = format !== undefined
    ? (joined.byteLength / omegaPcmBytesPerSecond(format)) * 1000
    : durations.every((value) => value !== undefined) ? durations.reduce((sum, value) => sum + value, 0) : undefined;
  const mimeType = format !== undefined ? "audio/wav" : transcribe?.mimeType;
  const filename = format !== undefined ? "utterance.wav" : transcribe?.filename;
  return {
    audio: format !== undefined ? encodeOmegaPcmWav(joined, format) : joined,
    ...(mimeType !== undefined ? { mimeType } : {}),
    ...(filename !== undefined ? { filename } : {}),
    frameCount: snapshot.frames.length,
    ...(durationMs !== undefined ? { durationMs } : {}),
    reason: snapshot.reason
  };
}

/** Create a buffer that joins audio frames into utterances and, given `speech`, transcribes each once. */
export function createOmegaUtteranceBuffer(options: OmegaUtteranceBufferOptions = {}): OmegaUtteranceBuffer {
  const cutter = new UtteranceCutter(options);
  let chain: Promise<unknown> = Promise.resolve();

  const finish = async (snapshot: Snapshot | undefined): Promise<OmegaUtterance | undefined> => {
    if (snapshot === undefined) return undefined;
    const utterance = utteranceOf(snapshot, cutter.pcm, options.transcribe);
    if (options.speech === undefined) return utterance;
    const result = await options.speech.transcribe({
      ...(options.transcribe ?? {}),
      audio: utterance.audio,
      ...(utterance.mimeType !== undefined ? { mimeType: utterance.mimeType } : {}),
      ...(utterance.filename !== undefined ? { filename: utterance.filename } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {})
    });
    return { ...utterance, transcript: result.text };
  };

  const serialize = (step: () => Promise<Snapshot | undefined> | Snapshot | undefined): Promise<Snapshot | undefined> => {
    const next = chain.then(() => {
      throwIfAborted(options.signal);
      return step();
    });
    chain = next.then(() => undefined, () => undefined);
    return next;
  };

  return {
    async append(audio, frame = {}) {
      return finish(await serialize(async () => cutter.push(await audioBytes(audio), frame)));
    },
    async commit() {
      return finish(await serialize(() => cutter.take("commit")));
    },
    clear() {
      cutter.clear();
    },
    get pending() {
      return cutter.pending;
    }
  };
}

/** Cut a stream of audio frames into utterances, at silences (with `pcm`) and at its end. Transcribes nothing. */
export async function* segmentOmegaUtterances(
  frames: AsyncIterable<OmegaSpeechAudioInput>,
  options: OmegaUtteranceSegmentationOptions = {},
  transcribe?: Pick<OmegaSpeechTranscribeInput, "mimeType" | "filename">
): AsyncIterable<OmegaUtterance> {
  const cutter = new UtteranceCutter(options);
  for await (const audio of frames) {
    const snapshot = cutter.push(await audioBytes(audio), {});
    if (snapshot !== undefined) yield utteranceOf(snapshot, cutter.pcm, transcribe);
  }
  const rest = cutter.take("end");
  if (rest !== undefined) yield utteranceOf(rest, cutter.pcm, transcribe);
}

/** The RMS of 16-bit little-endian PCM samples, from 0 to 1 of full scale. */
function pcm16Rms(bytes: Uint8Array): number {
  const samples = Math.floor(bytes.byteLength / 2);
  if (samples === 0) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, samples * 2);
  let sum = 0;
  for (let index = 0; index < samples; index += 1) {
    const sample = view.getInt16(index * 2, true) / 32768;
    sum += sample * sample;
  }
  return Math.sqrt(sum / samples);
}

async function audioBytes(audio: OmegaSpeechAudioInput): Promise<Uint8Array> {
  if (audio instanceof Uint8Array) return audio;
  if (audio instanceof ArrayBuffer) return new Uint8Array(audio);
  return new Uint8Array(await audio.arrayBuffer());
}

function nonNegative(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`Utterance buffer: ${name} must be a number of 0 or more (got ${value}).`);
  }
  return value;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Utterance buffer aborted.");
  }
}
