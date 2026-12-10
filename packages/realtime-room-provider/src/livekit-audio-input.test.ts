import { describe, expect, it } from "vitest";

import type { RealtimeRoomMediaFrame } from "@omega/core";

import {
  createLiveKitUtteranceDetector,
  fromLiveKitAudioTrack,
  type LiveKitAudioFrameLike,
  type LiveKitUtterance
} from "./livekit-audio-input.js";
import { decodeWav } from "./pcm.js";

const RATE = 16_000;

/** `ms` of audio as 10 ms frames: a tone at `amplitude` of full scale, or silence at 0. */
function frames(ms: number, amplitude: number, rate = RATE, channels = 1): LiveKitAudioFrameLike[] {
  const perFrame = rate / 100;
  return Array.from({ length: Math.round(ms / 10) }, (_, frameIndex) => {
    const data = new Int16Array(perFrame * channels);
    for (let index = 0; index < perFrame; index += 1) {
      const value = Math.round(Math.sin((2 * Math.PI * 300 * (frameIndex * perFrame + index)) / rate) * amplitude * 32767);
      for (let channel = 0; channel < channels; channel += 1) data[index * channels + channel] = value;
    }
    return { data, sampleRate: rate, channels, samplesPerChannel: perFrame };
  });
}

const silence = (ms: number) => frames(ms, 0);
const speech = (ms: number) => frames(ms, 0.3);

function detect(input: readonly LiveKitAudioFrameLike[], options = {}) {
  const detector = createLiveKitUtteranceDetector(options);
  const found: LiveKitUtterance[] = [];
  for (const frame of input) {
    const utterance = detector.push(frame);
    if (utterance) found.push(utterance);
  }
  const last = detector.flush();
  if (last) found.push(last);
  return found;
}

async function* stream(input: readonly LiveKitAudioFrameLike[]) {
  for (const frame of input) yield frame;
}

async function collect(source: AsyncIterable<RealtimeRoomMediaFrame>) {
  const out: RealtimeRoomMediaFrame[] = [];
  for await (const frame of source) out.push(frame);
  return out;
}

describe("the utterance detector", () => {
  it("finds an utterance between silences, with pre-roll and the trailing silence that ended it", () => {
    const [utterance, ...rest] = detect([...silence(500), ...speech(800), ...silence(1000)]);
    expect(rest).toEqual([]);
    expect(utterance).toMatchObject({ sampleRate: RATE, endedBy: "silence", startMs: 200 });
    // 300 ms of pre-roll, 800 ms of speech, then 700 ms of quiet ends it.
    expect(utterance!.speechMs).toBeCloseTo(800, 5);
    expect(utterance!.durationMs).toBeCloseTo(1800, 5);
    expect(utterance!.samples.length).toBe(1800 * 16);
    expect(utterance!.peakDbfs).toBeCloseTo(-13.5, 0);
  });

  it("drops a click shorter than minSpeechMs and keeps the speech after it", () => {
    const found = detect([...silence(200), ...speech(50), ...silence(900), ...speech(400), ...silence(800)]);
    expect(found).toHaveLength(1);
    expect(found[0]!.speechMs).toBeCloseTo(400, 5);
  });

  it("keeps short pauses inside one utterance, and splits on a pause as long as endSilenceMs", () => {
    const words = [...speech(300), ...silence(400), ...speech(300)];
    expect(detect([...words, ...silence(800)])).toHaveLength(1);
    const two = detect([...speech(300), ...silence(300), ...speech(300)], { endSilenceMs: 300 });
    expect(two.map((u) => [u.endedBy, Math.round(u.speechMs)])).toEqual([["silence", 300], ["stream_end", 300]]);
  });

  it("honours the threshold: a quiet voice under it is not speech", () => {
    const quiet = frames(600, 0.003); // about -53 dBFS
    expect(detect([...quiet, ...silence(800)])).toEqual([]);
    expect(detect([...quiet, ...silence(800)], { thresholdDbfs: -60 })).toHaveLength(1);
  });

  it("ends an utterance that runs past maxUtteranceMs", () => {
    const found = detect(speech(2500), { maxUtteranceMs: 1000, preRollMs: 0 });
    expect(found.map((u) => u.endedBy)).toEqual(["max_length", "max_length", "stream_end"]);
    expect(Math.round(found[0]!.durationMs)).toBe(1000);
  });

  it("downmixes stereo, resamples to the first frame's rate, and reads only samplesPerChannel", () => {
    const stereo = frames(400, 0.3, 48_000, 2);
    const padded = stereo.map((frame) => {
      const data = new Int16Array(frame.data.length + 64);
      data.set(frame.data);
      data.fill(32767, frame.data.length);
      return { ...frame, data };
    });
    const [utterance] = detect([...silence(100), ...padded, ...silence(800)]);
    expect(utterance!.sampleRate).toBe(RATE);
    expect(utterance!.peakDbfs).toBeCloseTo(-13.5, 0);
    expect(utterance!.samples.length).toBe((100 + 400 + 700) * 16);
  });

  it("refuses a threshold that is not a number", () => {
    expect(() => createLiveKitUtteranceDetector({ endSilenceMs: -1 })).toThrow(/endSilenceMs/);
    expect(() => createLiveKitUtteranceDetector({ thresholdDbfs: Number.NaN })).toThrow(/thresholdDbfs/);
  });
});

describe("fromLiveKitAudioTrack", () => {
  it("yields one final WAV frame per utterance, named for the participant and track", async () => {
    const out = await collect(fromLiveKitAudioTrack(
      stream([...silence(300), ...speech(600), ...silence(800), ...speech(500), ...silence(800)]),
      {
        participantIdentity: "caller",
        participantSid: "PA_1",
        track: { id: "TR_mic", source: "microphone" },
        metadata: { room: "branch-line" }
      }
    ));
    expect(out).toHaveLength(2);
    expect(out.map((frame) => [frame.sequence, frame.final, frame.kind, frame.mimeType])).toEqual([
      [1, true, "audio", "audio/wav"],
      [2, true, "audio", "audio/wav"]
    ]);
    expect(out[0]).toMatchObject({
      participantIdentity: "caller",
      participantSid: "PA_1",
      track: { id: "TR_mic", source: "microphone", kind: "audio" },
      timestampMs: 0,
      durationMs: 1600,
      metadata: { room: "branch-line", vad: { speechMs: 600, thresholdDbfs: -45, sampleRate: RATE, endedBy: "silence" } }
    });
    const wav = decodeWav(out[1]!.data as Uint8Array);
    expect(wav.sampleRate).toBe(RATE);
    expect(wav.samples.length).toBe(out[1]!.durationMs! * 16);
  });

  it("yields what it heard when the stream ends mid-utterance, and nothing for silence alone", async () => {
    const ended = await collect(fromLiveKitAudioTrack(stream([...silence(100), ...speech(400)])));
    expect(ended.map((frame) => frame.metadata?.vad)).toMatchObject([{ endedBy: "stream_end", speechMs: 400 }]);
    expect(await collect(fromLiveKitAudioTrack(stream(silence(2000))))).toEqual([]);
  });

  it("stops at the abort signal and drops the utterance in progress", async () => {
    const controller = new AbortController();
    async function* aborting() {
      yield* speech(300);
      controller.abort();
      yield* speech(300);
    }
    expect(await collect(fromLiveKitAudioTrack(aborting(), { signal: controller.signal }))).toEqual([]);
  });
});
