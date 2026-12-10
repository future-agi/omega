import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { OmegaSpeechProvider, OmegaSpeechTranscribeInput } from "./speech.js";
import { decodeOmegaPcmWav, encodeOmegaPcmWav } from "./speech-wav.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { AgentSpec, ContentPart } from "./types.js";

const FRAME_BYTES = 640; // 20 ms of 16 kHz 16-bit mono PCM
const pcmFrame = (byte: number) => new Uint8Array(FRAME_BYTES).fill(byte);
const audioPart = (bytes: Uint8Array, mimeType: string): ContentPart => ({ type: "audio", data: Buffer.from(bytes).toString("base64"), mimeType });

function recordingSpeech() {
  const calls: OmegaSpeechTranscribeInput[] = [];
  const speech: OmegaSpeechProvider = {
    id: "recording-speech",
    supports: ["audio", "text"],
    async transcribe(input) {
      calls.push(input);
      return { text: `utterance of ${(input.audio as Uint8Array).byteLength} bytes` };
    },
    async synthesize() {
      return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
    }
  };
  return { speech, calls };
}

async function runWith(input: ContentPart[], options: { audioPartTranscription?: "utterance" | "part" } = {}) {
  const { speech, calls } = recordingSpeech();
  const model = scriptedModel({ id: "voice-model", turns: ["ok"] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), speechProvider: speech, ...options });
  const agent: AgentSpec = { id: "voice", name: "Voice", instructions: "Answer.", model: "voice-model", tools: [] };
  await runtime.run(agent, { input, sessionId: "voice-utterance" });
  const user = model.requests[0]!.messages.find((message) => message.role === "user")!;
  return { calls, user };
}

describe("OmegaRuntime transcribes a message's audio frames as one utterance", () => {
  it("joins fifty 20 ms raw PCM parts into one transcription", async () => {
    const parts = Array.from({ length: 50 }, (_, index) => audioPart(pcmFrame(index), "audio/pcm"));
    const { calls, user } = await runWith(parts);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mimeType).toBe("audio/pcm");
    const audio = calls[0]!.audio as Uint8Array;
    expect(audio.byteLength).toBe(50 * FRAME_BYTES);
    expect(audio[FRAME_BYTES * 49]).toBe(49);
    expect(user.content).toEqual([{ type: "text", text: `utterance of ${50 * FRAME_BYTES} bytes` }]);
  });

  it("wraps joined raw PCM in a WAV file when the media type names its rate, so any speech endpoint can read it", async () => {
    const parts = [1, 2, 3].map((byte) => audioPart(pcmFrame(byte), "audio/pcm;rate=24000;channels=1"));
    const { calls } = await runWith(parts);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mimeType).toBe("audio/wav");
    const wav = decodeOmegaPcmWav(calls[0]!.audio as Uint8Array);
    expect(wav?.format).toEqual({ sampleRate: 24_000, channels: 1, bitsPerSample: 16 });
    expect(wav?.data.byteLength).toBe(3 * FRAME_BYTES);
    expect(wav?.data[2 * FRAME_BYTES]).toBe(3);
  });

  it("reads audio/L16 as big-endian, as its media type defines, and writes little-endian WAV samples", async () => {
    const sample = new Uint8Array([0x12, 0x34, 0x56, 0x78]);
    const { calls } = await runWith([audioPart(sample, "audio/L16;rate=16000"), audioPart(sample, "audio/L16;rate=16000")]);
    expect(calls).toHaveLength(1);
    const wav = decodeOmegaPcmWav(calls[0]!.audio as Uint8Array);
    expect(wav?.format.sampleRate).toBe(16_000);
    expect([...wav!.data]).toEqual([0x34, 0x12, 0x78, 0x56, 0x34, 0x12, 0x78, 0x56]);
  });

  it("wraps a single raw PCM part with a rate, too", async () => {
    const { calls } = await runWith([audioPart(pcmFrame(7), "audio/pcm;rate=16000")]);
    expect(calls[0]!.mimeType).toBe("audio/wav");
    expect(decodeOmegaPcmWav(calls[0]!.audio as Uint8Array)?.data.byteLength).toBe(FRAME_BYTES);
  });

  it("joins WAV parts of one format into one WAV file over their samples", async () => {
    const parts = [1, 2, 3].map((byte) => audioPart(encodeOmegaPcmWav(pcmFrame(byte), { sampleRate: 16_000 }), "audio/wav"));
    const { calls } = await runWith(parts);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mimeType).toBe("audio/wav");
    expect(decodeOmegaPcmWav(calls[0]!.audio as Uint8Array)?.data.byteLength).toBe(3 * FRAME_BYTES);
  });

  it("keeps text between audio runs, and transcribes each run once", async () => {
    const { calls, user } = await runWith([
      { type: "text", text: "Caller says:" },
      audioPart(pcmFrame(1), "audio/pcm"),
      audioPart(pcmFrame(2), "audio/pcm"),
      { type: "text", text: "then:" },
      audioPart(pcmFrame(3), "audio/pcm")
    ]);
    expect(calls).toHaveLength(2);
    expect(user.content).toEqual([
      { type: "text", text: "Caller says:" },
      { type: "text", text: `utterance of ${2 * FRAME_BYTES} bytes` },
      { type: "text", text: "then:" },
      { type: "text", text: `utterance of ${FRAME_BYTES} bytes` }
    ]);
  });

  it("transcribes each part on its own when the formats differ or cannot be joined", async () => {
    const wavA = encodeOmegaPcmWav(pcmFrame(1), { sampleRate: 16_000 });
    const wavB = encodeOmegaPcmWav(pcmFrame(2), { sampleRate: 24_000 });
    const mp3 = new Uint8Array([0xff, 0xfb, 1, 2]);
    const { calls } = await runWith([
      audioPart(wavA, "audio/wav"),
      audioPart(wavB, "audio/wav"),
      audioPart(mp3, "audio/mpeg"),
      audioPart(mp3, "audio/mpeg"),
      audioPart(pcmFrame(3), "audio/pcm")
    ]);
    expect(calls.map((call) => call.mimeType)).toEqual(["audio/wav", "audio/wav", "audio/mpeg", "audio/pcm"]);
  });

  it("leaves a single part's bytes as they are", async () => {
    const bytes = new TextEncoder().encode("fake-wav-bytes");
    const { calls } = await runWith([audioPart(bytes, "audio/wav")]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.audio).toEqual(bytes);
  });

  it("with audioPartTranscription: \"part\" transcribes every part on its own, as before", async () => {
    const parts = Array.from({ length: 5 }, (_, index) => audioPart(pcmFrame(index), "audio/pcm"));
    const { calls, user } = await runWith(parts, { audioPartTranscription: "part" });
    expect(calls).toHaveLength(5);
    expect(calls.map((call) => call.mimeType)).toEqual(Array(5).fill("audio/pcm"));
    expect(user.content).toHaveLength(5);
  });
});

describe("OmegaRuntime joins compressed audio frames of one stream", () => {
  const bytesOf = (call: OmegaSpeechTranscribeInput) => [...(call.audio as Uint8Array)];

  it("joins fifty MP3 frames into one transcription", async () => {
    const frame = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4]);
    const { calls } = await runWith(Array.from({ length: 50 }, () => audioPart(frame, "audio/mpeg")));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mimeType).toBe("audio/mpeg");
    expect((calls[0]!.audio as Uint8Array).byteLength).toBe(400);
  });

  it("drops an ID3v2 tag from MP3 parts after the first", async () => {
    const first = new Uint8Array([0xff, 0xfb, 0x90, 0x64, 9]);
    const second = new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 2, 0xaa, 0xbb, 0xff, 0xfb, 0x90, 0x64, 8]);
    const { calls } = await runWith([audioPart(first, "audio/mpeg"), audioPart(second, "audio/mpeg")]);
    expect(calls).toHaveLength(1);
    expect(bytesOf(calls[0]!)).toEqual([0xff, 0xfb, 0x90, 0x64, 9, 0xff, 0xfb, 0x90, 0x64, 8]);
  });

  it("joins a WebM header chunk with its continuation chunks", async () => {
    const type = "audio/webm;codecs=opus";
    const { calls } = await runWith([
      audioPart(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2]), type),
      audioPart(new Uint8Array([0x1f, 0x43, 0xb6, 0x75, 3]), type),
      audioPart(new Uint8Array([4, 5]), type)
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mimeType).toBe(type);
    expect(bytesOf(calls[0]!)).toEqual([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 0x1f, 0x43, 0xb6, 0x75, 3, 4, 5]);
  });

  it("joins an Ogg stream's first page with later pages", async () => {
    const { calls } = await runWith([
      audioPart(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 0x02, 1]), "audio/ogg"),
      audioPart(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 0x00, 2]), "audio/ogg")
    ]);
    expect(calls).toHaveLength(1);
  });

  // Guards: these pass before the change and must keep passing.
  it("guard: two complete WebM files stay two requests", async () => {
    const file = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1]);
    const { calls } = await runWith([audioPart(file, "audio/webm"), audioPart(file, "audio/webm")]);
    expect(calls).toHaveLength(2);
  });

  it("guard: two Ogg parts that each open a stream stay two requests", async () => {
    const page = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 0x02, 1]);
    const { calls } = await runWith([audioPart(page, "audio/ogg"), audioPart(page, "audio/ogg")]);
    expect(calls).toHaveLength(2);
  });

  it("guard: audioPartTranscription \"part\" keeps three MP3 parts apart", async () => {
    const frame = new Uint8Array([0xff, 0xfb, 1, 2]);
    const { calls } = await runWith([audioPart(frame, "audio/mpeg"), audioPart(frame, "audio/mpeg"), audioPart(frame, "audio/mpeg")], { audioPartTranscription: "part" });
    expect(calls).toHaveLength(3);
  });
});

describe("OmegaRuntime caps the size of a joined compressed request", () => {
  const MIB = 1024 * 1024;
  const mp3Part = (size: number) => { const bytes = new Uint8Array(size).fill(7); bytes[0] = 0xff; bytes[1] = 0xfb; return audioPart(bytes, "audio/mpeg"); };

  it("starts a new request when joining the next MP3 part would pass 24 MiB", async () => {
    const { calls } = await runWith([mp3Part(9 * MIB), mp3Part(9 * MIB), mp3Part(9 * MIB)]);
    expect(calls.map((call) => (call.audio as Uint8Array).byteLength)).toEqual([18 * MIB, 9 * MIB]);
  });

  it("guard: parts that stay under the cap are one request", async () => {
    const { calls } = await runWith([mp3Part(5 * MIB), mp3Part(5 * MIB)]);
    expect(calls).toHaveLength(1);
  });
});
