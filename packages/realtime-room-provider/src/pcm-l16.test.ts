import { describe, expect, it } from "vitest";

import { decodeSpeechAudio, encodeWav, pcm16FromBytes, resamplePcm16, toMonoPcm16 } from "./pcm.js";

describe("W4-P9: L16 speech playback", () => {
  it("decodes network-order signed L16 samples instead of byte-swapping their amplitudes", () => {
    const audio = new Uint8Array([0x01, 0x02, 0xfe, 0xfe, 0x7f, 0xff, 0x80, 0x00, 0xff, 0xff]);
    const decoded = decodeSpeechAudio(audio, "audio/L16;rate=24000;channels=1", 24_000);

    expect(Array.from(decoded.samples)).toEqual([258, -258, 32767, -32768, -1]);
    expect(decoded).toMatchObject({ sampleRate: 24_000, channels: 1 });
  });

  it("honors L16 rate and channel parameters so playback downmixes and resamples correctly", () => {
    // Two stereo frames: [258, 774], [-258, -774], encoded in network byte order.
    const audio = new Uint8Array([0x01, 0x02, 0x03, 0x06, 0xfe, 0xfe, 0xfc, 0xfa]);
    const decoded = decodeSpeechAudio(audio, ' Audio/L16 ; CHANNELS = "2" ; RATE = "8000" ', 24_000);

    expect(decoded).toMatchObject({ sampleRate: 8_000, channels: 2 });
    expect(Array.from(decoded.samples)).toEqual([258, 774, -258, -774]);
    const mono = toMonoPcm16(decoded.samples, decoded.channels);
    expect(Array.from(mono)).toEqual([516, -516]);
    expect(Array.from(resamplePcm16(mono, decoded.sampleRate, 16_000))).toEqual([516, 0, -516, -516]);
  });

  it("keeps the configured rate and mono defaults when L16 parameters are absent", () => {
    const audio = new Uint8Array([0x01, 0x02]);
    const decoded = decodeSpeechAudio(audio, "audio/L16", 16_000);

    expect(decoded).toMatchObject({ sampleRate: 16_000, channels: 1 });
    expect(Array.from(decoded.samples)).toEqual([258]);
    expect(decodeSpeechAudio(audio, "audio/L16").sampleRate).toBe(24_000);
  });

  it("copies an offset L16 view into its own buffer and drops a trailing odd byte", () => {
    const padded = new Uint8Array([0xaa, 0x01, 0x02, 0xfe, 0xfe, 0x99, 0xbb]);
    const audio = padded.subarray(1, 6);
    const decoded = decodeSpeechAudio(audio, "audio/l16;rate=16000");

    expect(Array.from(decoded.samples)).toEqual([258, -258]);
    expect(decoded.samples.byteOffset).toBe(0);
    expect(decoded.samples.buffer.byteLength).toBe(4);
    expect(decoded.samples.buffer).not.toBe(padded.buffer);
    audio.fill(0);
    expect(Array.from(decoded.samples)).toEqual([258, -258]);
  });

  it.each([
    "rate=0",
    "rate=-8000",
    "rate=8000.5",
    "rate=Infinity",
    "rate=9007199254740992",
    "rate=8000=16000",
    'rate="8000',
    "channels=0",
    "channels=-1",
    "channels=1.5",
    "channels=two",
    "channels=",
    "channels"
  ])("refuses invalid L16 metadata rather than silently playing it as mono PCM: %s", (parameter) => {
    expect(() => decodeSpeechAudio(new Uint8Array([0x01, 0x02]), `audio/L16;${parameter}`))
      .toThrow(/L16.*positive integer/);
  });

  it("preserves little-endian PCM, raw PCM and WAV playback", () => {
    const littleEndian = new Uint8Array([0x02, 0x01, 0xfe, 0xfe]);
    expect(Array.from(pcm16FromBytes(littleEndian))).toEqual([258, -258]);
    for (const contentType of ["audio/pcm", "audio/raw", "audio/pcm;rate=8000;channels=2"]) {
      const decoded = decodeSpeechAudio(littleEndian, contentType, 16_000);
      expect(Array.from(decoded.samples)).toEqual([258, -258]);
      expect(decoded).toMatchObject({ sampleRate: 16_000, channels: 1 });
    }
    const wav = encodeWav(new Int16Array([258, -258]), 22_050, 2);
    for (const contentType of ["audio/wav", "application/octet-stream"]) {
      const decoded = decodeSpeechAudio(wav, contentType, 16_000);
      expect(Array.from(decoded.samples)).toEqual([258, -258]);
      expect(decoded).toMatchObject({ sampleRate: 22_050, channels: 2 });
    }
  });
});
