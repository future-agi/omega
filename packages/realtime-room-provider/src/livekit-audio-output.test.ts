import { describe, expect, it } from "vitest";

import { createLiveKitSpeaker, type LiveKitAudioOutputSdk } from "./livekit-audio-output.js";
import { encodeWav, pcm16FromBytes } from "./pcm.js";

/** A stand-in for the parts of rtc-node the speaker uses; it records every call. */
function fakeRtc() {
  const log: string[] = [];
  const captured: { data: Int16Array; sampleRate: number; channels: number; samplesPerChannel: number }[] = [];
  let release: (() => void) | undefined;
  let holdCapture = false;
  class AudioFrame {
    constructor(readonly data: Int16Array, readonly sampleRate: number, readonly channels: number, readonly samplesPerChannel: number) {}
  }
  class AudioSource {
    constructor(readonly sampleRate: number, readonly numChannels: number, readonly queueSize?: number) {
      log.push(`source ${sampleRate} Hz x${numChannels} queue ${queueSize}`);
    }
    async captureFrame(frame: AudioFrame) {
      captured.push(frame);
      if (holdCapture) await new Promise<void>((resolve) => { release = resolve; });
    }
    clearQueue() { log.push("clearQueue"); }
    async waitForPlayout() { log.push("waitForPlayout"); }
    async close() { log.push("source closed"); }
  }
  const rtc = {
    AudioFrame,
    AudioSource,
    LocalAudioTrack: {
      createAudioTrack(name: string, source: unknown) {
        log.push(`track ${name}`);
        return { sid: "TR_local", source, async close(closeSource?: boolean) { log.push(`track closed (source too: ${closeSource})`); } };
      }
    },
    TrackPublishOptions: class { constructor(readonly init: { source: number }) {} },
    TrackSource: { SOURCE_MICROPHONE: 2 }
  } satisfies LiveKitAudioOutputSdk;
  const participant = {
    published: [] as { options: unknown }[],
    async publishTrack(_track: unknown, options: object) {
      this.published.push({ options });
      log.push("publishTrack");
      return { sid: "TR_published" };
    },
    async unpublishTrack(sid: string, stop?: boolean) { log.push(`unpublishTrack ${sid} ${stop}`); }
  };
  return {
    rtc,
    participant,
    log,
    captured,
    hold: (on = true) => { holdCapture = on; },
    releaseOne: () => { const next = release; release = undefined; next?.(); }
  };
}

const ramp = (length: number) => Int16Array.from({ length }, (_, index) => index);

describe("createLiveKitSpeaker", () => {
  it("publishes a microphone track and plays WAV audio into it in 10 ms frames", async () => {
    const { rtc, participant, log, captured } = fakeRtc();
    const speaker = await createLiveKitSpeaker(rtc, participant, { sampleRate: 16_000, trackName: "agent-voice" });
    expect(speaker.trackSid).toBe("TR_published");
    expect(participant.published[0]!.options).toMatchObject({ init: { source: 2 } });
    const playback = await speaker.play(encodeWav(ramp(400), 16_000), "audio/wav");
    expect(playback).toEqual({ durationMs: 30, frames: 3, interrupted: false });
    expect(captured.map((frame) => [frame.sampleRate, frame.channels, frame.samplesPerChannel, frame.data.length])).toEqual([
      [16_000, 1, 160, 160], [16_000, 1, 160, 160], [16_000, 1, 160, 160]
    ]);
    // Each frame owns an exactly-sized buffer; the last one is padded with silence.
    expect(captured.every((frame) => frame.data.byteOffset === 0 && frame.data.buffer.byteLength === 320)).toBe(true);
    expect(Array.from(captured[1]!.data.subarray(0, 3))).toEqual([160, 161, 162]);
    expect(captured[2]!.data[79]).toBe(399);
    expect(captured[2]!.data[80]).toBe(0);
    expect(log).toEqual(["source 16000 Hz x1 queue 1000", "track agent-voice", "publishTrack", "waitForPlayout"]);
  });

  it("resamples and downmixes to the track's format, and reads raw PCM at pcmSampleRate", async () => {
    const { rtc, participant, captured } = fakeRtc();
    const speaker = await createLiveKitSpeaker(rtc, participant, { sampleRate: 48_000 });
    const stereo = new Int16Array(2 * 1600);
    stereo.fill(1000);
    expect((await speaker.play(encodeWav(stereo, 16_000, 2), "audio/wav")).durationMs).toBe(100);
    expect(captured.every((frame) => frame.samplesPerChannel === 480 && frame.data[0] === 1000)).toBe(true);
    captured.length = 0;
    const raw = new Uint8Array(new Int16Array(2400).fill(7).buffer); // 100 ms at 24 kHz
    expect((await speaker.play(raw, "audio/pcm")).frames).toBe(10);
    expect(pcm16FromBytes(new Uint8Array(captured[0]!.data.buffer))[0]).toBe(7);
  });

  it("plays one call after another, and stop() cuts off what plays and what waits", async () => {
    const fake = fakeRtc();
    const speaker = await createLiveKitSpeaker(fake.rtc, fake.participant, { sampleRate: 16_000 });
    fake.hold();
    const first = speaker.play(encodeWav(ramp(1600), 16_000), "audio/wav");
    const second = speaker.play(encodeWav(ramp(1600), 16_000), "audio/wav");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fake.captured).toHaveLength(1);
    speaker.stop();
    fake.releaseOne();
    expect(await first).toEqual({ durationMs: 10, frames: 1, interrupted: true });
    expect(await second).toEqual({ durationMs: 0, frames: 0, interrupted: true });
    expect(fake.log).toContain("clearQueue");
    expect(fake.log).not.toContain("waitForPlayout");
    // After a stop, the same speaker plays the next answer normally.
    fake.hold(false);
    expect(await speaker.play(encodeWav(ramp(160), 16_000), "audio/wav")).toEqual({ durationMs: 10, frames: 1, interrupted: false });
  });

  it("refuses compressed audio, and close() unpublishes the track and releases the source", async () => {
    const { rtc, participant, log } = fakeRtc();
    const speaker = await createLiveKitSpeaker(rtc, participant);
    expect(speaker.sampleRate).toBe(48_000);
    await expect(speaker.play(new Uint8Array([0xff, 0xfb]), "audio/mpeg")).rejects.toThrow(/wav or pcm/);
    // A failed call does not block the queue.
    expect((await speaker.play(encodeWav(ramp(480), 48_000), "audio/wav")).frames).toBe(1);
    await speaker.close();
    await speaker.close();
    expect(log.slice(-3)).toEqual(["clearQueue", "unpublishTrack TR_published true", "track closed (source too: true)"]);
    expect(await speaker.play(encodeWav(ramp(480), 48_000), "audio/wav")).toMatchObject({ interrupted: true, frames: 0 });
  });

  it("refuses a sample rate that is not positive", async () => {
    const { rtc, participant } = fakeRtc();
    await expect(createLiveKitSpeaker(rtc, participant, { sampleRate: 0 })).rejects.toThrow(/sampleRate/);
  });
});
