import { describe, expect, it } from "vitest";
import { runAgent } from "./framework.js";
import {
  streamOmegaVoiceTurn,
  type OmegaSpeechProvider,
  type OmegaSpeechSynthesizeInput,
  type OmegaVoiceTurnStreamEvent,
  type OmegaVoiceTurnStreamInput
} from "./speech.js";
import { decodeOmegaPcmWav, encodeOmegaPcmWav } from "./speech-wav.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { ModelProvider, ModelStreamEvent } from "./types.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A stand-in speech provider whose "audio" is the UTF-8 bytes of the text it was asked to speak. */
function standInSpeech(options: { synthesizeMs?: number; hang?: (text: string) => boolean } = {}) {
  const calls: { text: string; signal: AbortSignal | undefined }[] = [];
  const speech: OmegaSpeechProvider = {
    id: "stand-in-speech",
    supports: ["audio", "text"],
    async transcribe(input) {
      return { text: decoder.decode(input.audio as Uint8Array) };
    },
    async synthesize(input: OmegaSpeechSynthesizeInput) {
      calls.push({ text: input.text, signal: input.signal });
      if (options.hang?.(input.text) === true) {
        await new Promise<never>((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
        });
      }
      if (options.synthesizeMs !== undefined) await sleep(options.synthesizeMs);
      return { audio: encoder.encode(input.text), format: "mp3", contentType: "audio/mpeg" };
    }
  };
  return { speech, calls };
}

/** A `run` callback that streams `deltas` through `onModelStreamEvent`, awaiting `between(i)` before delta i. */
function streamingRun(deltas: readonly string[], between: (index: number) => Promise<unknown> = async () => {}) {
  const run: OmegaVoiceTurnStreamInput["run"] = async (_transcript, { onModelStreamEvent }) => {
    await onModelStreamEvent?.({ kind: "model.stream.started" });
    for (const [index, delta] of deltas.entries()) {
      await between(index);
      await onModelStreamEvent?.({ kind: "model.stream.delta", content: delta });
    }
    await onModelStreamEvent?.({ kind: "model.stream.completed", response: { content: deltas.join("") } });
    return deltas.join("");
  };
  return run;
}

async function collect(events: AsyncIterable<OmegaVoiceTurnStreamEvent>) {
  const seen: OmegaVoiceTurnStreamEvent[] = [];
  for await (const event of events) seen.push(event);
  return seen;
}

/** Sentence mode is opt-in: every turn in these tests asks for it unless it passes its own `synthesisSegmentation`. */
const sentenceTurn = (input: OmegaVoiceTurnStreamInput) => streamOmegaVoiceTurn({ synthesisSegmentation: "sentence", ...input });

const kinds = (events: readonly OmegaVoiceTurnStreamEvent[]) => events.map((event) => event.kind);

describe("streamOmegaVoiceTurn speaks sentence by sentence while the model writes", () => {
  it("emits the first sentence's audio before the model has finished writing", async () => {
    const { speech, calls } = standInSpeech();
    let sawAudio!: () => void;
    const firstAudio = new Promise<void>((resolve) => { sawAudio = resolve; });
    const noAudio = sleep(2_000).then(() => { throw new Error("no audio before the model finished writing"); });
    const deltas = ["The Soma branch opens", " at 10:00 today.", " It closes", " at 20:00."];
    // The model may only write its last delta once the caller has heard audio.
    const run = streamingRun(deltas, (index) => (index === 3 ? Promise.race([firstAudio, noAudio]) : Promise.resolve()));

    const events: OmegaVoiceTurnStreamEvent[] = [];
    for await (const event of sentenceTurn({ speech, audio: encoder.encode("when does soma open"), run })) {
      events.push(event);
      if (event.kind === "voice.synthesis.audio_delta") sawAudio();
    }

    expect(calls.map((call) => call.text)).toEqual(["The Soma branch opens at 10:00 today.", "It closes at 20:00."]);
    const order = kinds(events);
    expect(order.indexOf("voice.synthesis.audio_delta")).toBeLessThan(order.lastIndexOf("voice.response.delta"));
    expect(order.indexOf("voice.synthesis.started")).toBeLessThan(order.indexOf("voice.response.completed"));
    expect(events.filter((event) => event.kind === "voice.synthesis.segment.started")).toEqual([
      { kind: "voice.synthesis.segment.started", segmentIndex: 0, text: "The Soma branch opens at 10:00 today." },
      { kind: "voice.synthesis.segment.started", segmentIndex: 1, text: "It closes at 20:00." }
    ]);
    const completed = events.at(-1);
    expect(completed?.kind).toBe("voice.turn.completed");
    if (completed?.kind !== "voice.turn.completed") throw new Error("no result");
    expect(completed.result.responseText).toBe(deltas.join(""));
    expect(decoder.decode(completed.result.responseAudio)).toBe("The Soma branch opens at 10:00 today.It closes at 20:00.");
  });

  it("keeps each segment's events together and in order, even when a later segment is ready first", async () => {
    const speech: OmegaSpeechProvider = {
      id: "streaming-stand-in",
      supports: ["audio", "text"],
      async transcribe() { return { text: "q" }; },
      async synthesize() { throw new Error("synthesizeStream is used"); },
      async *synthesizeStream(input) {
        const slow = input.text.startsWith("First");
        for (const piece of [`${input.text}#1`, `${input.text}#2`]) {
          await sleep(slow ? 40 : 1);
          yield { kind: "speech.synthesis.audio_delta", audio: encoder.encode(piece), format: "pcm", contentType: "audio/pcm" };
        }
        yield { kind: "speech.synthesis.completed", result: { audio: encoder.encode(`${input.text}#1${input.text}#2`), format: "pcm", contentType: "audio/pcm" } };
      }
    };
    const events = await collect(sentenceTurn({
      speech,
      audio: new Uint8Array([1]),
      run: async () => "First sentence is slow. Second one is quick."
    }));
    const synthesis = events.filter((event) => event.kind.startsWith("voice.synthesis.")).map((event) => {
      if (event.kind === "voice.synthesis.audio_delta") return `audio ${decoder.decode(event.audio)}`;
      if (event.kind === "voice.synthesis.segment.started" || event.kind === "voice.synthesis.segment.completed") {
        return `${event.kind.slice("voice.synthesis.".length)} ${event.segmentIndex}`;
      }
      return event.kind.slice("voice.synthesis.".length);
    });
    expect(synthesis).toEqual([
      "started",
      "segment.started 0",
      "audio First sentence is slow.#1",
      "audio First sentence is slow.#2",
      "segment.completed 0",
      "segment.started 1",
      "audio Second one is quick.#1",
      "audio Second one is quick.#2",
      "segment.completed 1",
      "completed"
    ]);
  });

  it("joins the segments' WAV files into one WAV file in the result", async () => {
    const pcm = (byte: number) => new Uint8Array(320).fill(byte);
    const speech: OmegaSpeechProvider = {
      id: "wav-stand-in",
      supports: ["audio", "text"],
      async transcribe() { return { text: "q" }; },
      async synthesize(input) {
        return { audio: encodeOmegaPcmWav(pcm(input.text.length), { sampleRate: 16_000 }), format: "wav", contentType: "audio/wav" };
      }
    };
    const events = await collect(sentenceTurn({
      speech,
      audio: new Uint8Array([1]),
      synthesize: { format: "wav" },
      run: async () => "One sentence here. And a second one."
    }));
    const completed = events.find((event) => event.kind === "voice.turn.completed");
    if (completed?.kind !== "voice.turn.completed") throw new Error("no result");
    const wav = decodeOmegaPcmWav(completed.result.responseAudio);
    expect(wav?.data.byteLength).toBe(640);
    expect(completed.result.audioFormat).toBe("wav");
  });

  it("speaks the rest of the returned text when the run returns more than it streamed", async () => {
    const { speech, calls } = standInSpeech();
    await collect(sentenceTurn({
      speech,
      audio: new Uint8Array([1]),
      run: async (_t, { onModelStreamEvent }) => {
        await onModelStreamEvent?.({ kind: "model.stream.delta", content: "Opening hours are ten to eight. " });
        return "Opening hours are ten to eight. Closed on Sundays.";
      }
    }));
    expect(calls.map((call) => call.text)).toEqual(["Opening hours are ten to eight.", "Closed on Sundays."]);
  });

  it("speaks only what it streamed when the returned text is not a continuation of it", async () => {
    const { speech, calls } = standInSpeech();
    const events = await collect(sentenceTurn({
      speech,
      audio: new Uint8Array([1]),
      run: async (_t, { onModelStreamEvent }) => {
        await onModelStreamEvent?.({ kind: "model.stream.delta", content: "Let me check the hours." });
        return "The Soma branch opens at 10:00.";
      }
    }));
    expect(calls.map((call) => call.text)).toEqual(["Let me check the hours."]);
    expect(events.find((event) => event.kind === "voice.response.completed")).toEqual({
      kind: "voice.response.completed",
      responseText: "The Soma branch opens at 10:00."
    });
  });

  it("with synthesisSegmentation: \"response\" synthesizes the whole answer once, after the model finishes", async () => {
    const { speech, calls } = standInSpeech();
    const events = await collect(sentenceTurn({
      speech,
      audio: new Uint8Array([1]),
      synthesisSegmentation: "response",
      run: streamingRun(["First sentence. ", "Second sentence."])
    }));
    expect(calls.map((call) => call.text)).toEqual(["First sentence. Second sentence."]);
    const order = kinds(events);
    expect(order).not.toContain("voice.synthesis.segment.started");
    expect(order.indexOf("voice.response.completed")).toBeLessThan(order.indexOf("voice.synthesis.started"));
    expect(events.find((event) => event.kind === "voice.synthesis.started")).toEqual({
      kind: "voice.synthesis.started",
      responseText: "First sentence. Second sentence."
    });
  });

  it("by default waits for the whole answer and synthesizes it once, so existing callers keep their events", async () => {
    const { speech, calls } = standInSpeech();
    const events = await collect(streamOmegaVoiceTurn({
      speech,
      audio: new Uint8Array([1]),
      run: streamingRun(["First sentence. ", "Second sentence."])
    }));
    expect(calls.map((call) => call.text)).toEqual(["First sentence. Second sentence."]);
    expect(kinds(events)).not.toContain("voice.synthesis.segment.started");
  });

  it("removes its listener from a long-lived synthesize signal when the turn ends", async () => {
    const { speech } = standInSpeech();
    const shared = new AbortController();
    let added = 0;
    let removed = 0;
    const add = shared.signal.addEventListener.bind(shared.signal);
    const remove = shared.signal.removeEventListener.bind(shared.signal);
    shared.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => { added += 1; add(...args); }) as AbortSignal["addEventListener"];
    shared.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => { removed += 1; remove(...args); }) as AbortSignal["removeEventListener"];
    for (let turn = 0; turn < 3; turn += 1) {
      await collect(sentenceTurn({ speech, audio: new Uint8Array([1]), synthesize: { signal: shared.signal }, run: async () => "One. Two." }));
    }
    expect(added).toBeGreaterThan(0);
    expect(removed).toBe(added);
  });

  it("synthesizes an empty answer once, as before", async () => {
    const { speech, calls } = standInSpeech();
    await collect(sentenceTurn({ speech, audio: new Uint8Array([1]), run: async () => "" }));
    expect(calls.map((call) => call.text)).toEqual([""]);
  });

  it("refuses a synthesisConcurrency that is not a positive integer", async () => {
    const { speech } = standInSpeech();
    await expect(collect(sentenceTurn({ speech, audio: new Uint8Array([1]), synthesisConcurrency: 0, run: async () => "x" })))
      .rejects.toThrow(RangeError);
  });
});

describe("barge-in cancels the synthesis still pending", () => {
  const sentences = ["Alpha sentence one.", " Bravo sentence two.", " Charlie sentence three.", " Delta sentence four."];
  const hangs = (text: string) => text.startsWith("Bravo") || text.startsWith("Charlie");

  it("an aborted signal stops the turn, aborts in-flight synthesis and starts no more", async () => {
    const { speech, calls } = standInSpeech({ hang: hangs });
    const controller = new AbortController();
    const events: OmegaVoiceTurnStreamEvent[] = [];
    await expect(async () => {
      for await (const event of sentenceTurn({
        speech,
        audio: new Uint8Array([1]),
        signal: controller.signal,
        run: async () => sentences.join("")
      })) {
        events.push(event);
        if (event.kind === "voice.synthesis.segment.completed") controller.abort(new Error("the caller spoke again"));
      }
    }).rejects.toThrow("the caller spoke again");

    expect(events.at(-1)).toEqual({ kind: "voice.turn.failed", error: "the caller spoke again" });
    // Two segments synthesize at a time: Charlie starts when Alpha finishes; Delta never starts.
    expect(calls.map((call) => call.text)).toEqual(["Alpha sentence one.", "Bravo sentence two.", "Charlie sentence three."]);
    expect(calls.every((call) => call.signal?.aborted === true)).toBe(true);
    expect(events.filter((event) => event.kind === "voice.synthesis.segment.started")).toHaveLength(1);
    expect(kinds(events)).not.toContain("voice.turn.completed");
  });

  it("an abort wakes the turn even when the speech provider ignores its signal", async () => {
    const speech: OmegaSpeechProvider = {
      id: "deaf-stand-in",
      supports: ["audio", "text"],
      async transcribe() { return { text: "q" }; },
      synthesize: () => new Promise<never>(() => {})
    };
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("barge-in")), 20);
    await expect(collect(sentenceTurn({ speech, audio: new Uint8Array([1]), signal: controller.signal, run: async () => "Hello there, caller." })))
      .rejects.toThrow("barge-in");
  });

  it("leaving the loop early aborts in-flight synthesis and starts no more", async () => {
    const { speech, calls } = standInSpeech({ hang: hangs });
    for await (const event of sentenceTurn({
      speech,
      audio: new Uint8Array([1]),
      synthesisConcurrency: 1,
      run: async () => sentences.join("")
    })) {
      if (event.kind === "voice.synthesis.segment.completed") break;
    }
    // One segment at a time: Bravo was synthesizing when the loop ended; Charlie and Delta never start.
    expect(calls.map((call) => call.text)).toEqual(["Alpha sentence one.", "Bravo sentence two."]);
    expect(calls[1]?.signal?.aborted).toBe(true);
    await sleep(10);
    expect(calls).toHaveLength(2);
  });

  it("a failed segment fails the turn and aborts the segments after it", async () => {
    const calls: { text: string; signal: AbortSignal | undefined }[] = [];
    const speech: OmegaSpeechProvider = {
      id: "failing-stand-in",
      supports: ["audio", "text"],
      async transcribe() { return { text: "q" }; },
      async synthesize(input) {
        calls.push({ text: input.text, signal: input.signal });
        if (input.text.startsWith("Alpha")) throw new Error("speech server down");
        return new Promise<never>((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
    };
    const events: OmegaVoiceTurnStreamEvent[] = [];
    await expect(async () => {
      for await (const event of sentenceTurn({ speech, audio: new Uint8Array([1]), run: async () => sentences.join("") })) {
        events.push(event);
      }
    }).rejects.toThrow("speech server down");
    expect(events.at(-1)).toEqual({ kind: "voice.turn.failed", error: "speech server down" });
    expect(calls[1]?.signal?.aborted).toBe(true);
  });
});

describe("time to first audio with a scripted streaming model", () => {
  /** A scripted model that streams its reply word by word, one word every `wordMs`. */
  function slowStreamingModel(reply: string, wordMs: number): ModelProvider {
    const scripted = scriptedModel({ id: "scripted-voice", stream: true, turns: [reply] });
    return {
      ...scripted,
      async *stream(request) {
        for await (const event of scripted.stream!(request) as AsyncIterable<ModelStreamEvent>) {
          if (event.kind === "model.stream.delta") await sleep(wordMs);
          yield event;
        }
      }
    };
  }

  async function timeTurn(segmentation: OmegaVoiceTurnStreamInput["synthesisSegmentation"]) {
    const reply = "The Soma branch opens at ten today. It closes at eight tonight, and on Sundays it stays closed all day.";
    const model = slowStreamingModel(reply, 25);
    const { speech } = standInSpeech({ synthesizeMs: 30 });
    const started = performance.now();
    let firstAudioMs: number | undefined;
    let modelDoneMs: number | undefined;
    for await (const event of sentenceTurn({
      speech,
      audio: encoder.encode("when does soma open"),
      ...(segmentation !== undefined ? { synthesisSegmentation: segmentation } : {}),
      run: async (transcript, { onModelStreamEvent }) => {
        const result = await runAgent(
          { name: "Branch desk", instructions: "Answer briefly.", model: model.id },
          transcript,
          { providers: [model], run: onModelStreamEvent !== undefined ? { onModelStreamEvent } : {} }
        );
        return String(result.content);
      }
    })) {
      // The first audio a player can start on: an audio delta, or the whole file when the provider sends one.
      const audio = event.kind === "voice.synthesis.audio_delta" || event.kind === "voice.synthesis.completed";
      if (audio && firstAudioMs === undefined) firstAudioMs = performance.now() - started;
      if (event.kind === "voice.response.completed") modelDoneMs = performance.now() - started;
    }
    return { firstAudioMs: firstAudioMs!, modelDoneMs: modelDoneMs! };
  }

  it("hears the first sentence well before the model finishes, where the whole-answer mode waits for it", async () => {
    const sentence = await timeTurn(undefined);
    const whole = await timeTurn("response");
    // eslint-disable-next-line no-console
    console.log(
      `time to first audio: sentence ${Math.round(sentence.firstAudioMs)} ms (model done at ${Math.round(sentence.modelDoneMs)} ms); ` +
        `response ${Math.round(whole.firstAudioMs)} ms (model done at ${Math.round(whole.modelDoneMs)} ms)`
    );
    expect(sentence.firstAudioMs).toBeLessThan(sentence.modelDoneMs);
    expect(whole.firstAudioMs).toBeGreaterThanOrEqual(whole.modelDoneMs);
    // Compare each run to ITS OWN model-done instant, so machine load (which stretches every sleep in
    // both runs) cannot flip the verdict: sentence mode starts audio at least 150 ms before its model
    // finished (the first sentence is ~8 of ~21 words, ~300 ms of streaming left), while the whole-answer
    // mode cannot start before its model finished.
    expect(sentence.modelDoneMs - sentence.firstAudioMs).toBeGreaterThan(150);
    expect(sentence.modelDoneMs - sentence.firstAudioMs).toBeGreaterThan(whole.modelDoneMs - whole.firstAudioMs);
  }, 20_000);
});

describe("latency governance of a sentence-by-sentence turn", () => {
  it("reads the clock six times and counts only the synthesis after the model finished as tts", async () => {
    const { speech } = standInSpeech();
    // stt 0-100, llm 100-500; the first segment starts synthesizing at 300; the last audio ends at 560.
    const ticks: number[] = [];
    let reads = 0;
    const script = [0, 100, 100, 300, 500, 560];
    const clock = () => {
      const value = script[reads] ?? 999;
      reads += 1;
      ticks.push(value);
      return value;
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const events: OmegaVoiceTurnStreamEvent[] = [];
    for await (const event of sentenceTurn({
      speech,
      audio: new Uint8Array([1]),
      latencySlo: { mouthToEarMs: 2_000, degradeModel: "fake:small" },
      clock,
      run: streamingRun(["First sentence here. ", "Second sentence."], (index) => (index === 1 ? gate : Promise.resolve()))
    })) {
      events.push(event);
      if (event.kind === "voice.synthesis.segment.started") release();
    }
    expect(reads).toBe(6);
    const completed = events.at(-1);
    if (completed?.kind !== "voice.turn.completed") throw new Error("no result");
    expect(completed.result.latencyDecision).toMatchObject({ kind: "PASS", totalMs: 560 });
  });
});
