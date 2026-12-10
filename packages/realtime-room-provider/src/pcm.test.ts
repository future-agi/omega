import { describe, expect, it } from "vitest";

import {
  decodeSpeechAudio,
  decodeWav,
  encodeWav,
  frameLevelDbfs,
  pcm16FromBytes,
  resamplePcm16,
  toMonoPcm16
} from "./pcm.js";

/** A sine tone as 16-bit PCM: `amplitude` is a fraction of full scale. */
function tone(sampleRate: number, ms: number, amplitude = 0.5, hz = 440): Int16Array {
  const length = Math.round((sampleRate * ms) / 1000);
  const samples = new Int16Array(length);
  for (let index = 0; index < length; index += 1) {
    samples[index] = Math.round(Math.sin((2 * Math.PI * hz * index) / sampleRate) * amplitude * 32767);
  }
  return samples;
}

describe("WAV", () => {
  it("round-trips 16-bit mono PCM with a 44-byte header", () => {
    const samples = new Int16Array([0, 1, -1, 32767, -32768, 1234]);
    const wav = encodeWav(samples, 16_000);
    expect(wav.byteLength).toBe(44 + samples.byteLength);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe("WAVE");
    const decoded = decodeWav(wav);
    expect(decoded.sampleRate).toBe(16_000);
    expect(decoded.channels).toBe(1);
    expect(Array.from(decoded.samples)).toEqual(Array.from(samples));
  });

  it("finds the data chunk after other chunks, and reads a stereo file", () => {
    const pcm = new Int16Array([10, -10, 20, -20]);
    const wav = encodeWav(pcm, 22_050, 2);
    // Insert a LIST chunk between fmt and data, as many encoders do.
    const list = new Uint8Array([0x4c, 0x49, 0x53, 0x54, 4, 0, 0, 0, 1, 2, 3, 4]);
    const withList = new Uint8Array(wav.byteLength + list.byteLength);
    withList.set(wav.subarray(0, 36), 0);
    withList.set(list, 36);
    withList.set(wav.subarray(36), 36 + list.byteLength);
    const decoded = decodeWav(withList);
    expect(decoded.sampleRate).toBe(22_050);
    expect(decoded.channels).toBe(2);
    expect(Array.from(decoded.samples)).toEqual([10, -10, 20, -20]);
  });

  it("reads a streamed WAV whose data size is a placeholder", () => {
    const wav = encodeWav(new Int16Array([5, 6, 7]), 24_000);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    view.setUint32(4, 0xffffffff, true);
    view.setUint32(40, 0xffffffff, true);
    expect(Array.from(decodeWav(wav).samples)).toEqual([5, 6, 7]);
  });

  it("reads WAV bytes that start at an odd offset inside a larger buffer", () => {
    const wav = encodeWav(new Int16Array([300, -300, 600]), 16_000);
    const padded = new Uint8Array(wav.byteLength + 1);
    padded.set(wav, 1);
    expect(Array.from(decodeWav(padded.subarray(1)).samples)).toEqual([300, -300, 600]);
  });

  it("converts 32-bit float WAV to 16-bit", () => {
    const header = encodeWav(new Int16Array(0), 16_000);
    const floats = new Float32Array([0, 0.5, -1]);
    const wav = new Uint8Array(44 + floats.byteLength);
    wav.set(header, 0);
    const view = new DataView(wav.buffer);
    view.setUint16(20, 3, true); // IEEE float
    view.setUint16(32, 4, true); // block align
    view.setUint16(34, 32, true); // bits per sample
    view.setUint32(40, floats.byteLength, true);
    new Uint8Array(wav.buffer, 44).set(new Uint8Array(floats.buffer));
    expect(Array.from(decodeWav(wav).samples)).toEqual([0, 16384, -32767]);
  });

  it("refuses bytes that are not a PCM WAV file", () => {
    expect(() => decodeWav(new TextEncoder().encode("ID3 an mp3 file"))).toThrow(/not a WAV file/);
    const wav = encodeWav(new Int16Array([1]), 16_000);
    new DataView(wav.buffer).setUint16(34, 8, true);
    expect(() => decodeWav(wav)).toThrow(/8-bit/);
  });
});

describe("PCM helpers", () => {
  it("copies little-endian bytes into an Int16Array that owns its buffer", () => {
    const bytes = new Uint8Array([0xff, 0x01, 0x34, 0x12, 0x00, 0x80, 0x99]);
    const samples = pcm16FromBytes(bytes.subarray(0, 6));
    expect(Array.from(samples)).toEqual([0x01ff, 0x1234, -32768]);
    expect(samples.byteOffset).toBe(0);
    expect(samples.buffer.byteLength).toBe(6);
  });

  it("averages channels down to mono", () => {
    expect(Array.from(toMonoPcm16(new Int16Array([100, 300, -100, -300]), 2))).toEqual([200, -200]);
    const mono = new Int16Array([1, 2]);
    expect(toMonoPcm16(mono, 1)).not.toBe(mono);
  });

  it("resamples by linear interpolation and keeps the duration", () => {
    const input = tone(24_000, 100);
    const output = resamplePcm16(input, 24_000, 16_000);
    expect(output.length).toBe(1600);
    expect(frameLevelDbfs(output)).toBeCloseTo(frameLevelDbfs(input), 0);
    expect(Array.from(resamplePcm16(new Int16Array([0, 100]), 8_000, 16_000))).toEqual([0, 50, 100, 100]);
    const same = new Int16Array([1, 2, 3]);
    expect(Array.from(resamplePcm16(same, 16_000, 16_000))).toEqual([1, 2, 3]);
  });

  it("measures a frame's level in dBFS", () => {
    expect(frameLevelDbfs(new Int16Array(160))).toBe(-120);
    expect(frameLevelDbfs(tone(16_000, 20, 1))).toBeCloseTo(-3, 0);
    expect(frameLevelDbfs(tone(16_000, 20, 0.01))).toBeCloseTo(-43, 0);
  });

  it("decodes speech audio by content type: WAV, or raw 16-bit PCM at a given rate", () => {
    const wav = encodeWav(new Int16Array([1, 2, 3]), 22_050);
    expect(decodeSpeechAudio(wav, "audio/wav")).toMatchObject({ sampleRate: 22_050, channels: 1 });
    expect(decodeSpeechAudio(wav, "audio/x-wav; codec=1").sampleRate).toBe(22_050);
    const raw = decodeSpeechAudio(new Uint8Array([1, 0, 2, 0]), "audio/pcm", 24_000);
    expect(raw).toMatchObject({ sampleRate: 24_000, channels: 1 });
    expect(Array.from(raw.samples)).toEqual([1, 2]);
    expect(() => decodeSpeechAudio(new Uint8Array([1]), "audio/mpeg")).toThrow(/audio\/mpeg/);
  });
});
