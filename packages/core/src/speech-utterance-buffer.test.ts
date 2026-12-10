import { describe, expect, it } from "vitest";
import { createOmegaBufferedStreamingSpeechProvider, type OmegaSpeechProvider, type OmegaSpeechTranscribeInput } from "./speech.js";
import { createOmegaUtteranceBuffer, segmentOmegaUtterances } from "./speech-utterance-buffer.js";
import { decodeOmegaPcmWav } from "./speech-wav.js";

const RATE = 16_000;
const FRAME_MS = 20;
const FRAME_BYTES = (RATE / 1000) * FRAME_MS * 2;

/** One 20 ms frame of 16 kHz 16-bit mono PCM: a 440 Hz tone, or silence. */
function frame(kind: "tone" | "silence", offset = 0): Uint8Array {
  const out = new Uint8Array(FRAME_BYTES);
  if (kind === "silence") return out;
  const view = new DataView(out.buffer);
  for (let index = 0; index < FRAME_BYTES / 2; index += 1) {
    view.setInt16(index * 2, Math.round(0.3 * 32767 * Math.sin((2 * Math.PI * 440 * (offset + index)) / RATE)), true);
  }
  return out;
}
const frames = (kind: "tone" | "silence", ms: number) => Array.from({ length: ms / FRAME_MS }, (_, i) => frame(kind, i * (FRAME_BYTES / 2)));

/** A speech provider that records each transcription and answers with its byte count. */
function countingSpeech() {
  const calls: OmegaSpeechTranscribeInput[] = [];
  const speech: OmegaSpeechProvider = {
    id: "counting-speech",
    supports: ["audio", "text"],
    async transcribe(input) {
      calls.push(input);
      return { text: `heard ${(input.audio as Uint8Array).byteLength} bytes` };
    },
    async synthesize() {
      return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
    }
  };
  return { speech, calls };
}

describe("createOmegaUtteranceBuffer", () => {
  it("transcribes fifty 20 ms PCM frames once, as one WAV file, when the final frame arrives", async () => {
    const { speech, calls } = countingSpeech();
    const buffer = createOmegaUtteranceBuffer({ pcm: { sampleRate: RATE }, speech, transcribe: { language: "en" } });
    const speech50 = frames("tone", 1000);
    const results = [];
    for (const [index, audio] of speech50.entries()) {
      results.push(await buffer.append(audio, { final: index === speech50.length - 1 }));
    }
    expect(results.slice(0, -1).every((result) => result === undefined)).toBe(true);
    const utterance = results.at(-1)!;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ mimeType: "audio/wav", filename: "utterance.wav", language: "en" });
    expect(utterance).toMatchObject({ reason: "final", frameCount: 50, durationMs: 1000, mimeType: "audio/wav", transcript: `heard ${44 + 50 * FRAME_BYTES} bytes` });
    const wav = decodeOmegaPcmWav(utterance.audio);
    expect(wav?.format).toEqual({ sampleRate: RATE, channels: 1, bitsPerSample: 16 });
    expect(wav?.data.byteLength).toBe(50 * FRAME_BYTES);
    expect(buffer.pending).toEqual({ frameCount: 0, byteLength: 0, durationMs: 0 });
  });

  it("commits on the silence after speech, then starts the next utterance", async () => {
    const { speech, calls } = countingSpeech();
    const buffer = createOmegaUtteranceBuffer({ pcm: { sampleRate: RATE }, speech });
    const reasons: string[] = [];
    for (const audio of [...frames("tone", 300), ...frames("silence", 600), ...frames("tone", 200)]) {
      const utterance = await buffer.append(audio);
      if (utterance !== undefined) reasons.push(`${utterance.reason} ${utterance.durationMs} ms`);
    }
    // 300 ms of speech, then the 480th ms of silence ends it.
    expect(reasons).toEqual(["silence 780 ms"]);
    const last = await buffer.commit();
    expect(last?.reason).toBe("commit");
    expect(calls).toHaveLength(2);
  });

  it("drops silence before anyone speaks, keeping 200 ms of lead-in", async () => {
    const buffer = createOmegaUtteranceBuffer({ pcm: { sampleRate: RATE } });
    for (const audio of frames("silence", 2000)) expect(await buffer.append(audio)).toBeUndefined();
    expect(buffer.pending.durationMs).toBe(200);
    for (const audio of frames("tone", 200)) await buffer.append(audio);
    const utterance = await buffer.commit();
    expect(utterance?.durationMs).toBe(400);
    expect(utterance?.transcript).toBeUndefined();
  });

  it("drops a click too short to be speech once the silence after it is long enough", async () => {
    const { speech, calls } = countingSpeech();
    const buffer = createOmegaUtteranceBuffer({ pcm: { sampleRate: RATE }, speech });
    for (const audio of [...frames("tone", 40), ...frames("silence", 600)]) expect(await buffer.append(audio)).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(buffer.pending.durationMs).toBeLessThanOrEqual(200);
  });

  it("commit() or a final frame on a buffer that holds only silence transcribes nothing", async () => {
    const { speech, calls } = countingSpeech();
    const buffer = createOmegaUtteranceBuffer({ pcm: { sampleRate: RATE }, speech });
    for (const audio of frames("silence", 600)) await buffer.append(audio);
    expect(await buffer.commit()).toBeUndefined();
    for (const audio of frames("silence", 600)) await buffer.append(audio);
    expect(await buffer.append(frame("silence"), { final: true })).toBeUndefined();
    expect(buffer.pending.frameCount).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("commits a long run of speech at maxUtteranceMs", async () => {
    const buffer = createOmegaUtteranceBuffer({ pcm: { sampleRate: RATE }, maxUtteranceMs: 1000 });
    const reasons: string[] = [];
    for (const audio of frames("tone", 1200)) {
      const utterance = await buffer.append(audio);
      if (utterance !== undefined) reasons.push(`${utterance.reason} ${utterance.durationMs} ms`);
    }
    expect(reasons).toEqual(["max_duration 1000 ms"]);
    expect(buffer.pending.durationMs).toBe(200);
  });

  it("with minSilenceMs: 0 only a final frame or commit() ends an utterance", async () => {
    const buffer = createOmegaUtteranceBuffer({ pcm: { sampleRate: RATE }, minSilenceMs: 0 });
    for (const audio of [...frames("tone", 200), ...frames("silence", 1000)]) expect(await buffer.append(audio)).toBeUndefined();
    expect((await buffer.append(frame("tone"), { final: true }))?.durationMs).toBe(1220);
  });

  it("without a PCM format joins the frames' bytes and keeps your media type", async () => {
    const { speech, calls } = countingSpeech();
    const buffer = createOmegaUtteranceBuffer({ speech, transcribe: { mimeType: "audio/webm", filename: "mic.webm" } });
    await buffer.append(new Uint8Array([1, 2]), { durationMs: 250 });
    await buffer.append(new Uint8Array([3]).buffer, { durationMs: 250 });
    const utterance = await buffer.append(new Blob([new Uint8Array([4])]), { final: true, durationMs: 250 });
    expect(utterance).toMatchObject({ reason: "final", frameCount: 3, durationMs: 750, mimeType: "audio/webm" });
    expect(utterance?.audio).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(calls[0]).toMatchObject({ mimeType: "audio/webm", filename: "mic.webm" });
  });

  it("commit() with nothing buffered and clear() both leave nothing to transcribe", async () => {
    const { speech, calls } = countingSpeech();
    const buffer = createOmegaUtteranceBuffer({ pcm: { sampleRate: RATE }, speech });
    expect(await buffer.commit()).toBeUndefined();
    for (const audio of frames("tone", 100)) await buffer.append(audio);
    buffer.clear();
    expect(await buffer.commit()).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("passes its signal to the transcription and refuses frames once it has aborted", async () => {
    const { speech, calls } = countingSpeech();
    const controller = new AbortController();
    const buffer = createOmegaUtteranceBuffer({ pcm: { sampleRate: RATE }, speech, signal: controller.signal });
    await buffer.append(frame("tone"), { final: true });
    expect(calls[0]?.signal).toBe(controller.signal);
    controller.abort(new Error("caller hung up"));
    await expect(buffer.append(frame("tone"))).rejects.toThrow("caller hung up");
  });

  it("refuses options out of range", () => {
    expect(() => createOmegaUtteranceBuffer({ pcm: { sampleRate: 0 } })).toThrow(RangeError);
    expect(() => createOmegaUtteranceBuffer({ minSilenceMs: -1 })).toThrow(RangeError);
    expect(() => createOmegaUtteranceBuffer({ silenceThreshold: 2 })).toThrow(RangeError);
    expect(() => createOmegaUtteranceBuffer({ maxUtteranceMs: -5 })).toThrow(RangeError);
  });
});

describe("segmentOmegaUtterances", () => {
  it("cuts a stream of frames at the silences and at its end", async () => {
    async function* mic() {
      for (const audio of [...frames("tone", 300), ...frames("silence", 500), ...frames("tone", 200)]) yield audio;
    }
    const cuts = [];
    for await (const utterance of segmentOmegaUtterances(mic(), { pcm: { sampleRate: RATE } })) {
      cuts.push(`${utterance.reason} ${utterance.frameCount}`);
    }
    expect(cuts).toEqual(["silence 39", "end 11"]);
  });
});

describe("segmentOmegaUtterances at the end of a stream", () => {
  it("does not make an utterance of the silence after the last one", async () => {
    async function* mic() {
      const parts = [...frames("silence", 400), ...frames("tone", 300), ...frames("silence", 800), ...frames("tone", 200), ...frames("silence", 1500)];
      for (const audio of parts) yield audio;
    }
    const cuts = [];
    for await (const utterance of segmentOmegaUtterances(mic(), { pcm: { sampleRate: RATE } })) cuts.push(utterance.reason);
    expect(cuts).toEqual(["silence", "silence"]);
  });

  it("with silence detection off still yields whatever is left at the end", async () => {
    async function* mic() {
      for (const audio of frames("silence", 100)) yield audio;
    }
    const cuts = [];
    for await (const utterance of segmentOmegaUtterances(mic(), { pcm: { sampleRate: RATE }, minSilenceMs: 0 })) cuts.push(utterance.reason);
    expect(cuts).toEqual(["end"]);
  });
});

describe("createOmegaBufferedStreamingSpeechProvider utterance option", () => {
  async function* stream(parts: readonly Uint8Array[]) {
    for (const part of parts) yield part;
  }

  it("transcribes a stream of 20 ms frames once per utterance instead of once per frame", async () => {
    const { speech, calls } = countingSpeech();
    const buffered = createOmegaBufferedStreamingSpeechProvider(speech, { utterance: { pcm: { sampleRate: RATE } } });
    const deltas: string[] = [];
    for await (const event of buffered.transcribeStream!({ audioStream: stream(frames("tone", 1000)), language: "en" })) {
      if (event.kind === "speech.transcription.delta") deltas.push(event.textDelta);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ mimeType: "audio/wav", filename: "utterance.wav", language: "en" });
    expect(deltas).toEqual([`heard ${44 + 50 * FRAME_BYTES} bytes`]);
  });

  it("transcribes two utterances twice when the stream ends in silence", async () => {
    const { speech, calls } = countingSpeech();
    const buffered = createOmegaBufferedStreamingSpeechProvider(speech, { utterance: { pcm: { sampleRate: RATE } } });
    const parts = [...frames("silence", 400), ...frames("tone", 300), ...frames("silence", 800), ...frames("tone", 200), ...frames("silence", 1500)];
    for await (const _event of buffered.transcribeStream!({ audioStream: stream(parts) })) { /* drain */ }
    expect(calls).toHaveLength(2);
  });

  it("without the option still transcribes each frame on its own", async () => {
    const { speech, calls } = countingSpeech();
    const buffered = createOmegaBufferedStreamingSpeechProvider(speech);
    for await (const _event of buffered.transcribeStream!({ audioStream: stream(frames("tone", 100)) })) { /* drain */ }
    expect(calls).toHaveLength(5);
  });

  it("refuses utterance together with minChunkBytes", () => {
    const { speech } = countingSpeech();
    expect(() => createOmegaBufferedStreamingSpeechProvider(speech, { minChunkBytes: 1, utterance: {} })).toThrow(RangeError);
  });
});
