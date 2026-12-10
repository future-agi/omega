/**
 * LiveKit audio out: a speaker that publishes the agent's voice into a room as a microphone track.
 *
 * `createLiveKitSpeaker` creates an `AudioSource` at a fixed rate, wraps it in a `LocalAudioTrack`
 * and publishes it. `play(audio, contentType)` decodes text-to-speech audio (WAV, or raw 16-bit PCM),
 * downmixes and resamples it to the track's rate, and captures it in short frames; it resolves when
 * the room has played it. `stop()` cuts the voice off at once, for barge-in.
 *
 * The SDK comes in as an argument (`import * as rtc from "@livekit/rtc-node"`), so Omega depends on
 * no LiveKit package.
 */
import { decodeSpeechAudio, resamplePcm16, toMonoPcm16 } from "./pcm.js";

/** The parts of rtc-node's `AudioSource` the speaker calls. */
export interface LiveKitAudioSourceLike {
  captureFrame(frame: object): Promise<void>;
  clearQueue(): void;
  waitForPlayout(): Promise<void>;
  close(): Promise<void>;
}

/** The parts of rtc-node's `LocalAudioTrack` the speaker calls. */
export interface LiveKitLocalAudioTrackLike {
  readonly sid?: string | undefined;
  close(closeSource?: boolean): Promise<void>;
}

/** What the speaker needs from `import * as rtc from "@livekit/rtc-node"`. */
export interface LiveKitAudioOutputSdk {
  readonly AudioFrame: new (data: Int16Array, sampleRate: number, channels: number, samplesPerChannel: number) => object;
  readonly AudioSource: new (sampleRate: number, numChannels: number, queueSize?: number) => LiveKitAudioSourceLike;
  readonly LocalAudioTrack: { createAudioTrack(name: string, source: LiveKitAudioSourceLike): LiveKitLocalAudioTrackLike };
  readonly TrackPublishOptions: new (init: { source: number }) => object;
  readonly TrackSource: { readonly SOURCE_MICROPHONE: number };
}

/** The room's `localParticipant`, once connected. */
export interface LiveKitPublishingParticipantLike {
  publishTrack(track: LiveKitLocalAudioTrackLike, options: object): Promise<{ readonly sid?: string | undefined }>;
  unpublishTrack(trackSid: string, stopOnUnpublish?: boolean): Promise<void>;
}

export interface LiveKitSpeakerOptions {
  /** The published track's name. @default "omega-agent-voice" */
  readonly trackName?: string;
  /** The track's sample rate; audio at another rate is resampled to it. @default 48000 */
  readonly sampleRate?: number;
  /** The length of each captured frame. @default 10 */
  readonly frameMs?: number;
  /** The rate of raw `audio/pcm` audio, which has no header. OpenAI's `pcm` format is 24 kHz. @default 24000 */
  readonly pcmSampleRate?: number;
  /** How much audio the source buffers ahead of the room, in ms. @default 1000 */
  readonly queueSizeMs?: number;
}

/** What one `play` call did. */
export interface LiveKitSpeakerPlayback {
  /** The audio captured into the track, in ms. */
  readonly durationMs: number;
  readonly frames: number;
  /** `stop()` or `close()` cut it short, or it was queued behind audio that was stopped. */
  readonly interrupted: boolean;
}

/** A speaker with the shape `play(audio, contentType)` and `stop()` that room code expects. */
export interface LiveKitSpeaker {
  /** The published track's id, for clients that want to find it. */
  readonly trackSid: string | undefined;
  readonly sampleRate: number;
  /**
   * Speak `audio` into the room; resolves when the room has played it, or when `stop()` cut it short.
   * Calls queue: each starts after the one before it has played.
   */
  play(audio: Uint8Array, contentType: string): Promise<LiveKitSpeakerPlayback>;
  /** Drop what is playing and what is queued. Later `play` calls play normally. */
  stop(): void;
  /** Stop, unpublish the track and release the source. */
  close(): Promise<void>;
}

/** Publish an audio track for the agent's voice on `participant` and return the speaker that feeds it. */
export async function createLiveKitSpeaker(
  rtc: LiveKitAudioOutputSdk,
  participant: LiveKitPublishingParticipantLike,
  options: LiveKitSpeakerOptions = {}
): Promise<LiveKitSpeaker> {
  const sampleRate = positive(options.sampleRate ?? 48_000, "sampleRate");
  const frameMs = positive(options.frameMs ?? 10, "frameMs");
  const pcmSampleRate = positive(options.pcmSampleRate ?? 24_000, "pcmSampleRate");
  const samplesPerFrame = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const source = new rtc.AudioSource(sampleRate, 1, options.queueSizeMs ?? 1000);
  const track = rtc.LocalAudioTrack.createAudioTrack(options.trackName ?? "omega-agent-voice", source);
  const publication = await participant.publishTrack(track, new rtc.TrackPublishOptions({ source: rtc.TrackSource.SOURCE_MICROPHONE }));
  const trackSid = publication.sid ?? track.sid;

  let generation = 0;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const speakNow = async (audio: Uint8Array, contentType: string, mine: number): Promise<LiveKitSpeakerPlayback> => {
    const current = () => mine === generation && !closed;
    if (!current()) {
      return { durationMs: 0, frames: 0, interrupted: true };
    }
    const decoded = decodeSpeechAudio(audio, contentType, pcmSampleRate);
    const samples = resamplePcm16(toMonoPcm16(decoded.samples, decoded.channels), decoded.sampleRate, sampleRate);
    let frames = 0;
    for (let offset = 0; offset < samples.length; offset += samplesPerFrame) {
      if (!current()) {
        return { durationMs: (frames * samplesPerFrame * 1000) / sampleRate, frames, interrupted: true };
      }
      // A fresh, exactly-sized array per frame: rtc-node sends a frame's whole underlying buffer.
      const chunk = new Int16Array(samplesPerFrame);
      chunk.set(samples.subarray(offset, Math.min(offset + samplesPerFrame, samples.length)));
      await source.captureFrame(new rtc.AudioFrame(chunk, sampleRate, 1, samplesPerFrame));
      frames += 1;
    }
    if (current()) {
      await source.waitForPlayout();
    }
    return { durationMs: (frames * samplesPerFrame * 1000) / sampleRate, frames, interrupted: !current() };
  };

  return {
    trackSid,
    sampleRate,
    play(audio, contentType) {
      const mine = generation;
      const playback = queue.then(() => speakNow(audio, contentType, mine));
      queue = playback.catch(() => undefined);
      return playback;
    },
    stop() {
      generation += 1;
      if (!closed) {
        source.clearQueue();
      }
    },
    async close() {
      if (closed) {
        return;
      }
      generation += 1;
      closed = true;
      source.clearQueue();
      if (trackSid !== undefined) {
        await participant.unpublishTrack(trackSid, true);
      }
      await track.close(true);
    }
  };
}

function positive(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`LiveKit speaker: ${name} must be a positive number, got ${value}.`);
  }
  return value;
}
