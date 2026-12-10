import { describe, expect, it } from "vitest";
import { createOmegaBufferedStreamingSpeechProvider, type OmegaSpeechAudioInput, type OmegaSpeechProvider } from "./speech.js";

// createOmegaBufferedStreamingSpeechProvider sends each chunk to `transcribe` on its own unless
// `minChunkBytes` is set; then it joins consecutive chunks until they reach that size, so fifty 20 ms
// frames are not fifty speech-to-text calls on fragments.
describe("createOmegaBufferedStreamingSpeechProvider minChunkBytes", () => {
  function recorder() {
    const calls: Uint8Array[] = [];
    const base: OmegaSpeechProvider = {
      id: "batch-stt",
      supports: ["audio", "text"],
      async transcribe(input) {
        const audio = input.audio instanceof Uint8Array ? input.audio : new Uint8Array(await new Blob([input.audio]).arrayBuffer());
        calls.push(audio);
        return { text: `part${calls.length}` };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    return { base, calls };
  }

  /** Fifty 20 ms frames of 16 kHz 16-bit mono PCM: 640 bytes each, byte value = frame number. */
  async function* frames(count = 50, size = 640): AsyncIterable<OmegaSpeechAudioInput> {
    for (let frame = 0; frame < count; frame += 1) yield new Uint8Array(size).fill(frame);
  }

  async function transcript(provider: OmegaSpeechProvider, audioStream: AsyncIterable<OmegaSpeechAudioInput>) {
    let text = "";
    for await (const event of provider.transcribeStream!({ audioStream, mimeType: "audio/pcm" })) {
      if (event.kind === "speech.transcription.completed") text = event.result.text;
    }
    return text;
  }

  it("without it, every chunk is one transcribe call (unchanged)", async () => {
    const { base, calls } = recorder();
    await transcript(createOmegaBufferedStreamingSpeechProvider(base), frames());
    expect(calls).toHaveLength(50);
  });

  it("joins frames until each call has at least minChunkBytes, and flushes the rest at the end", async () => {
    const { base, calls } = recorder();
    // One second of 16 kHz 16-bit mono PCM is 32,000 bytes = 50 frames; ask for 400 ms per call.
    const text = await transcript(createOmegaBufferedStreamingSpeechProvider(base, { minChunkBytes: 12_800 }), frames());
    expect(calls.map((audio) => audio.byteLength)).toEqual([12_800, 12_800, 6_400]);
    // The bytes arrive in order, nothing lost or repeated.
    const joined = calls.flatMap((audio) => [...audio]);
    expect(joined).toEqual([...Array.from({ length: 50 }, (_, frame) => new Array<number>(640).fill(frame)).flat()]);
    expect(text).toBe("part1 part2 part3");
  });

  it("reads ArrayBuffer and Blob chunks as bytes", async () => {
    const { base, calls } = recorder();
    async function* mixed(): AsyncIterable<OmegaSpeechAudioInput> {
      yield new Uint8Array([1, 2]).buffer;
      yield new Blob([new Uint8Array([3, 4])]);
      yield new Uint8Array([5]);
    }
    await transcript(createOmegaBufferedStreamingSpeechProvider(base, { minChunkBytes: 4 }), mixed());
    expect(calls.map((audio) => [...audio])).toEqual([[1, 2, 3, 4], [5]]);
  });

  it("refuses a minChunkBytes that is not a positive integer", () => {
    const { base } = recorder();
    expect(() => createOmegaBufferedStreamingSpeechProvider(base, { minChunkBytes: -1 })).toThrow(/minChunkBytes/);
    expect(() => createOmegaBufferedStreamingSpeechProvider(base, { minChunkBytes: 1.5 })).toThrow(/minChunkBytes/);
  });
});

describe("createOmegaBufferedStreamingSpeechProvider compressed streams", () => {
  function recorder() {
    const calls: number[][] = [];
    const base: OmegaSpeechProvider = {
      id: "batch-stt",
      supports: ["audio", "text"],
      async transcribe(input) {
        const audio = input.audio instanceof Uint8Array ? input.audio : new Uint8Array(await new Blob([input.audio]).arrayBuffer());
        calls.push([...audio]);
        return { text: `part${calls.length}` };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    return { base, calls };
  }
  async function* stream(chunks: number[][]): AsyncIterable<OmegaSpeechAudioInput> {
    for (const chunk of chunks) yield new Uint8Array(chunk);
  }
  async function run(provider: OmegaSpeechProvider, chunks: number[][], mimeType: string) {
    let text = "";
    for await (const event of provider.transcribeStream!({ audioStream: stream(chunks), mimeType })) {
      if (event.kind === "speech.transcription.completed") text = event.result.text;
    }
    return text;
  }
  const webmHeader = (tag: number) => [0x1a, 0x45, 0xdf, 0xa3, tag];

  it("joins a WebM header chunk and its continuation chunks into one request", async () => {
    const { base, calls } = recorder();
    await run(createOmegaBufferedStreamingSpeechProvider(base), [webmHeader(1), [2, 3], [4]], "audio/webm");
    expect(calls).toEqual([[0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]]);
  });

  it("starts a new request at a chunk that opens its own WebM stream", async () => {
    const { base, calls } = recorder();
    const text = await run(createOmegaBufferedStreamingSpeechProvider(base), [webmHeader(1), [2], webmHeader(3), [4]], "audio/webm");
    expect(calls).toEqual([[0x1a, 0x45, 0xdf, 0xa3, 1, 2], [0x1a, 0x45, 0xdf, 0xa3, 3, 4]]);
    expect(text).toBe("part1 part2");
  });

  it("joins fifty MP3 frames into one request", async () => {
    const { base, calls } = recorder();
    await run(createOmegaBufferedStreamingSpeechProvider(base), Array.from({ length: 50 }, () => [0xff, 0xfb, 0x90, 0x64, 7]), "audio/mpeg;codecs=mp3");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(250);
  });

  it("joins an Ogg stream's pages into one request", async () => {
    const { base, calls } = recorder();
    await run(createOmegaBufferedStreamingSpeechProvider(base), [[0x4f, 0x67, 0x67, 0x53, 0, 0x02, 1], [0x4f, 0x67, 0x67, 0x53, 0, 0, 2], [0x4f, 0x67, 0x67, 0x53, 0, 0, 3]], "audio/ogg");
    expect(calls).toHaveLength(1);
  });

  // Guards: these pass before the change.
  it("guard: minChunkBytes: 1 keeps one request per chunk", async () => {
    const { base, calls } = recorder();
    await run(createOmegaBufferedStreamingSpeechProvider(base, { minChunkBytes: 1 }), [webmHeader(1), [2, 3], [4]], "audio/webm");
    expect(calls).toHaveLength(3);
  });

  it("guard: raw PCM chunks stay one request each by default", async () => {
    const { base, calls } = recorder();
    await run(createOmegaBufferedStreamingSpeechProvider(base), [[1, 2], [3, 4], [5, 6]], "audio/pcm");
    expect(calls).toHaveLength(3);
  });
});

describe("createOmegaBufferedStreamingSpeechProvider compressed stream limits", () => {
  const MIB = 1024 * 1024;
  function sizeRecorder() {
    const sizes: number[] = [];
    const base: OmegaSpeechProvider = {
      id: "batch-stt",
      supports: ["audio", "text"],
      async transcribe(input) {
        sizes.push(input.audio instanceof Uint8Array ? input.audio.byteLength : (input.audio as Blob).size);
        return { text: `part${sizes.length}` };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    return { base, sizes };
  }
  const chunk = (size: number, head: number[] = []) => { const bytes = new Uint8Array(size).fill(3); bytes.set(head); return bytes; };

  it("starts a new WebM request when joining the next chunk would pass 24 MiB", async () => {
    const { base, sizes } = sizeRecorder();
    async function* chunks() { yield chunk(10 * MIB, [0x1a, 0x45, 0xdf, 0xa3]); yield chunk(10 * MIB); yield chunk(10 * MIB); }
    for await (const _event of createOmegaBufferedStreamingSpeechProvider(base).transcribeStream!({ audioStream: chunks(), mimeType: "audio/webm" })) void _event;
    expect(sizes).toEqual([20 * MIB, 10 * MIB]);
  });

  it("sends MP3 in blocks as the stream arrives, so partial transcripts appear before it ends", async () => {
    const { base, sizes } = sizeRecorder();
    let streamEnded = false;
    async function* chunks() { for (let index = 0; index < 3; index += 1) yield chunk(40 * 1024, [0xff, 0xfb]); streamEnded = true; }
    const deltasBeforeEnd: string[] = [];
    for await (const event of createOmegaBufferedStreamingSpeechProvider(base).transcribeStream!({ audioStream: chunks(), mimeType: "audio/mpeg" })) {
      if (event.kind === "speech.transcription.delta" && !streamEnded) deltasBeforeEnd.push(event.textDelta);
    }
    expect(deltasBeforeEnd).toHaveLength(1);
    expect(sizes).toEqual([80 * 1024, 40 * 1024]);
  });

  it("guard: a WebM stream under the cap is one request", async () => {
    const { base, sizes } = sizeRecorder();
    async function* chunks() { yield chunk(1 * MIB, [0x1a, 0x45, 0xdf, 0xa3]); yield chunk(1 * MIB); }
    for await (const _event of createOmegaBufferedStreamingSpeechProvider(base).transcribeStream!({ audioStream: chunks(), mimeType: "audio/webm" })) void _event;
    expect(sizes).toEqual([2 * MIB]);
  });
});
