import { describe, expect, it } from "vitest";
import { decodeOmegaPcmWav, encodeOmegaPcmWav, joinOmegaSpeechAudio } from "./speech-wav.js";

const pcm = (...samples: number[]) => {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return out;
};

describe("encodeOmegaPcmWav and decodeOmegaPcmWav", () => {
  it("wraps raw PCM in a 44-byte RIFF header and reads it back", () => {
    const data = pcm(0, 1000, -1000, 32767);
    const wav = encodeOmegaPcmWav(data, { sampleRate: 16_000 });
    expect(wav.byteLength).toBe(44 + data.byteLength);
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe("RIFF");
    expect(new TextDecoder().decode(wav.slice(8, 12))).toBe("WAVE");
    const decoded = decodeOmegaPcmWav(wav);
    expect(decoded?.format).toEqual({ sampleRate: 16_000, channels: 1, bitsPerSample: 16 });
    expect(decoded?.data).toEqual(data);
  });

  it("keeps the channel count and sample rate it is given", () => {
    const wav = encodeOmegaPcmWav(pcm(1, 2, 3, 4), { sampleRate: 48_000, channels: 2 });
    expect(decodeOmegaPcmWav(wav)?.format).toEqual({ sampleRate: 48_000, channels: 2, bitsPerSample: 16 });
  });

  it("reads a streamed WAV whose data size is unknown up to the end of the bytes", () => {
    const wav = encodeOmegaPcmWav(pcm(5, 6, 7), { sampleRate: 22_050 });
    new DataView(wav.buffer).setUint32(40, 0xffffffff, true);
    expect(decodeOmegaPcmWav(wav)?.data).toEqual(pcm(5, 6, 7));
  });

  it("skips chunks between fmt and data", () => {
    const data = pcm(9, 9);
    const plain = encodeOmegaPcmWav(data, { sampleRate: 8_000 });
    const list = new Uint8Array([0x4c, 0x49, 0x53, 0x54, 4, 0, 0, 0, 1, 2, 3, 4]);
    const withList = new Uint8Array(plain.byteLength + list.byteLength);
    withList.set(plain.slice(0, 36), 0);
    withList.set(list, 36);
    withList.set(plain.slice(36), 36 + list.byteLength);
    expect(decodeOmegaPcmWav(withList)?.data).toEqual(data);
  });

  it("returns undefined for bytes that are not a PCM WAV file", () => {
    expect(decodeOmegaPcmWav(new TextEncoder().encode("The Soma branch opens"))).toBeUndefined();
    expect(decodeOmegaPcmWav(new Uint8Array(0))).toBeUndefined();
  });

  it("refuses a sample rate or channel count that is not a positive integer", () => {
    expect(() => encodeOmegaPcmWav(pcm(1), { sampleRate: 0 })).toThrow(RangeError);
    expect(() => encodeOmegaPcmWav(pcm(1), { sampleRate: 16_000, channels: 1.5 })).toThrow(RangeError);
  });
});

describe("joinOmegaSpeechAudio", () => {
  it("returns a single piece as it is", () => {
    const only = new Uint8Array([1, 2, 3]);
    expect(joinOmegaSpeechAudio([only], "wav")).toBe(only);
  });

  it("joins WAV files of one format into one WAV file over the joined samples", () => {
    const first = encodeOmegaPcmWav(pcm(1, 2), { sampleRate: 16_000 });
    const second = encodeOmegaPcmWav(pcm(3, 4, 5), { sampleRate: 16_000 });
    const joined = joinOmegaSpeechAudio([first, second], "wav");
    const decoded = decodeOmegaPcmWav(joined);
    expect(decoded?.data).toEqual(pcm(1, 2, 3, 4, 5));
    expect(decoded?.format.sampleRate).toBe(16_000);
  });

  it("concatenates the bytes of headerless formats and of WAV files it cannot read", () => {
    expect(joinOmegaSpeechAudio([new Uint8Array([1]), new Uint8Array([2, 3])], "mp3")).toEqual(new Uint8Array([1, 2, 3]));
    expect(joinOmegaSpeechAudio([new Uint8Array([1]), new Uint8Array([2])], "wav")).toEqual(new Uint8Array([1, 2]));
  });

  it("concatenates WAV files whose formats differ rather than resample them", () => {
    const first = encodeOmegaPcmWav(pcm(1), { sampleRate: 16_000 });
    const second = encodeOmegaPcmWav(pcm(2), { sampleRate: 22_050 });
    expect(joinOmegaSpeechAudio([first, second], "wav").byteLength).toBe(first.byteLength + second.byteLength);
  });
});
