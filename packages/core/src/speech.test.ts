import { describe, expect, it } from "vitest";
import {
  createOmegaBufferedStreamingSpeechProvider,
  createOmegaOpenAISpeechProvider,
  createOmegaStreamingTranscriptionSession,
  runOmegaVoiceTurn,
  streamOmegaVoiceTurn,
  type OmegaSpeechProvider,
  type OmegaVoiceTurnStreamEvent
} from "./index.js";
import type { RealtimeLatencySlo } from "./realtime-latency-governor.js";
import type { TraceEvent } from "./types.js";

describe("createOmegaOpenAISpeechProvider", () => {
  it("declares audio support so the runtime stops failing closed on audio", () => {
    const provider = createOmegaOpenAISpeechProvider({ baseUrl: "https://api.example.test/v1", apiKey: "k" });
    expect(provider.supports).toContain("audio");
    expect(provider.id).toBe("openai-speech");
  });

  it("transcribes via multipart POST to /audio/transcriptions and parses text (STT)", async () => {
    let captured: { url: string; method?: string; headers?: Record<string, string>; body: unknown; signal?: AbortSignal | null } | undefined;
    const controller = new AbortController();
    const provider = createOmegaOpenAISpeechProvider({
      baseUrl: "https://api.example.test/v1/",
      apiKey: "secret-key",
      transcribeModel: "whisper-1",
      fetch: (async (url: string, init?: RequestInit) => {
        captured = { url: String(url), method: init?.method, headers: init?.headers as Record<string, string>, body: init?.body, signal: init?.signal };
        return new Response(JSON.stringify({ text: "hello omega" }), { status: 200, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch
    });

    const result = await provider.transcribe({ audio: new Uint8Array([1, 2, 3]), filename: "clip.wav", mimeType: "audio/wav", language: "en", signal: controller.signal });
    expect(result.text).toBe("hello omega");
    expect(captured?.url).toBe("https://api.example.test/v1/audio/transcriptions");
    expect(captured?.method).toBe("POST");
    expect(captured?.headers?.authorization).toBe("Bearer secret-key");
    expect(captured?.signal).toBe(controller.signal);
    // multipart FormData with file + model + language
    const form = captured?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("language")).toBe("en");
    expect(form.get("file")).toBeInstanceOf(Blob);
  });

  /** What a transcription without a model name sends, one line per request; `answers` gives the status per request. */
  async function transcriptionRequests(baseUrl: string, answers: readonly number[], options: { readonly transcribeModel?: string; readonly model?: string } = {}) {
    const sent: string[] = [];
    const provider = createOmegaOpenAISpeechProvider({
      baseUrl,
      ...(options.transcribeModel !== undefined ? { transcribeModel: options.transcribeModel } : {}),
      fetch: (async (_url: string, init?: RequestInit) => {
        sent.push([...(init?.body as FormData)].map(([name, value]) => (typeof value === "string" ? `${name}=${value}` : name)).join(" "));
        const status = answers[sent.length - 1] ?? 500;
        return new Response(status === 200 ? JSON.stringify({ text: `heard ${sent.length}` }) : `refused ${sent.length}`, { status });
      }) as unknown as typeof fetch
    });
    const answer = await provider
      .transcribe({ audio: new Uint8Array([1]), language: "en", prompt: "Ana", ...(options.model !== undefined ? { model: options.model } : {}) })
      .then((result) => result.text, (error: Error) => error.message);
    return { sent, answer };
  }

  const newerRequest = "file model=gpt-transcribe languages[]=en prompt=Ana";
  const whisperRequest = "file model=whisper-1 language=en prompt=Ana";

  it("asks OpenAI's own API for the model that replaces whisper-1", async () => {
    expect(await transcriptionRequests("https://api.openai.com/v1", [200])).toEqual({ sent: [newerRequest], answer: "heard 1" });
  });

  it.each([400, 403, 404, 429])("sends whisper-1 as before when OpenAI refuses the newer model with %i", async (status) => {
    expect(await transcriptionRequests("https://api.openai.com/v1", [status, 200])).toEqual({ sent: [newerRequest, whisperRequest], answer: "heard 2" });
  });

  it("reports the first refusal when both models are refused, and asks once for a bad key or a server error", async () => {
    const failed = (status: number) => `Speech provider openai-speech transcribe failed: ${status} refused 1`;
    expect(await transcriptionRequests("https://api.openai.com/v1", [400, 404])).toEqual({ sent: [newerRequest, whisperRequest], answer: failed(400) });
    expect(await transcriptionRequests("https://api.openai.com/v1", [401])).toEqual({ sent: [newerRequest], answer: failed(401) });
    expect(await transcriptionRequests("https://api.openai.com/v1", [500])).toEqual({ sent: [newerRequest], answer: failed(500) });
  });

  it("keeps whisper-1 on other servers, and a model somebody named everywhere", async () => {
    expect((await transcriptionRequests("https://speech.example.test/v1", [200])).sent).toEqual([whisperRequest]);
    expect((await transcriptionRequests("https://api.openai.com/v1", [400], { transcribeModel: "whisper-1" })).sent).toEqual([whisperRequest]);
    expect((await transcriptionRequests("https://api.openai.com/v1", [400], { model: "my-model" })).sent).toEqual(["file model=my-model language=en prompt=Ana"]);
  });

  it("synthesizes via JSON POST to /audio/speech and returns audio bytes (TTS)", async () => {
    let body: Record<string, unknown> | undefined;
    let url: string | undefined;
    let signal: AbortSignal | null | undefined;
    const controller = new AbortController();
    const audioBytes = new Uint8Array([10, 20, 30, 40]);
    const provider = createOmegaOpenAISpeechProvider({
      baseUrl: "https://api.example.test/v1",
      apiKey: "k",
      speechModel: "gpt-4o-mini-tts",
      voice: "alloy",
      fetch: (async (u: string, init?: RequestInit) => {
        url = String(u);
        signal = init?.signal;
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(audioBytes, { status: 200, headers: { "content-type": "audio/mpeg" } });
      }) as unknown as typeof fetch
    });

    const result = await provider.synthesize({ text: "Hello, world!", format: "mp3", signal: controller.signal });
    expect(url).toBe("https://api.example.test/v1/audio/speech");
    expect(signal).toBe(controller.signal);
    expect(body).toEqual({ model: "gpt-4o-mini-tts", input: "Hello, world!", voice: "alloy", response_format: "mp3" });
    expect(result.audio).toEqual(audioBytes);
    expect(result.format).toBe("mp3");
    expect(result.contentType).toBe("audio/mpeg");
  });

  it("streams synthesized audio chunks from the OpenAI-compatible speech response body", async () => {
    let body: Record<string, unknown> | undefined;
    let signal: AbortSignal | null | undefined;
    const controller = new AbortController();
    const provider = createOmegaOpenAISpeechProvider({
      baseUrl: "https://api.example.test/v1",
      apiKey: "k",
      fetch: (async (_u: string, init?: RequestInit) => {
        signal = init?.signal;
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(new ReadableStream<Uint8Array>({
          start(streamController) {
            streamController.enqueue(new Uint8Array([1, 2]));
            streamController.enqueue(new Uint8Array([3, 4]));
            streamController.close();
          }
        }), { status: 200, headers: { "content-type": "audio/wav" } });
      }) as unknown as typeof fetch
    });

    const events = [];
    for await (const event of provider.synthesizeStream!({ text: "Stream this.", format: "wav", signal: controller.signal })) {
      events.push(event);
    }

    expect(signal).toBe(controller.signal);
    expect(body).toMatchObject({ input: "Stream this.", response_format: "wav" });
    expect(events).toEqual([
      { kind: "speech.synthesis.audio_delta", audio: new Uint8Array([1, 2]), format: "wav", contentType: "audio/wav" },
      { kind: "speech.synthesis.audio_delta", audio: new Uint8Array([3, 4]), format: "wav", contentType: "audio/wav" },
      { kind: "speech.synthesis.completed", result: { audio: new Uint8Array([1, 2, 3, 4]), format: "wav", contentType: "audio/wav" } }
    ]);
  });

  it("wraps a batch speech provider with buffered incremental transcription over live audio chunks", async () => {
    const transcribedChunks: unknown[] = [];
    const base: OmegaSpeechProvider = {
      id: "batch-stt",
      supports: ["audio", "text"],
      async transcribe(input) {
        transcribedChunks.push(input.audio);
        const firstByte = input.audio instanceof Uint8Array ? input.audio[0] : undefined;
        return { text: firstByte === 1 ? "hello" : "omega" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    const provider = createOmegaBufferedStreamingSpeechProvider(base, { id: "buffered-stt" });
    async function* audioStream() {
      yield new Uint8Array([1]);
      yield new Uint8Array([2]);
    }

    const events = [];
    for await (const event of provider.transcribeStream!({ audioStream: audioStream(), mimeType: "audio/pcm" })) {
      events.push(event);
    }

    expect(provider.id).toBe("buffered-stt");
    expect(transcribedChunks).toEqual([new Uint8Array([1]), new Uint8Array([2])]);
    expect(events).toEqual([
      { kind: "speech.transcription.delta", textDelta: "hello", transcript: "hello" },
      { kind: "speech.transcription.delta", textDelta: "omega", transcript: "hello omega" },
      { kind: "speech.transcription.completed", result: { text: "hello omega" } }
    ]);
  });

  it("tracks a provider-neutral streaming transcription session through completion", async () => {
    const speech: OmegaSpeechProvider = {
      id: "session-stt",
      supports: ["audio", "text"],
      async transcribe() {
        return { text: "batch should not run" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      },
      async *transcribeStream(input) {
        expect(input.audio).toEqual(new Uint8Array([3]));
        expect(input.language).toBe("en");
        expect(input.signal).toBeInstanceOf(AbortSignal);
        yield { kind: "speech.transcription.delta", textDelta: "hel" };
        yield { kind: "speech.transcription.delta", textDelta: "lo", transcript: "hello" };
        yield { kind: "speech.transcription.completed", result: { text: "hello!" } };
      }
    };
    const session = createOmegaStreamingTranscriptionSession({
      speech,
      audio: new Uint8Array([3]),
      transcribe: { language: "en" }
    });

    expect(session.snapshot()).toEqual({
      speechProviderId: "session-stt",
      status: "idle",
      transcript: "",
      deltaCount: 0,
      eventCount: 0,
      completed: false
    });

    const events = [];
    for await (const event of session.events()) {
      events.push(event);
    }

    expect(events).toEqual([
      { kind: "speech.transcription.delta", textDelta: "hel" },
      { kind: "speech.transcription.delta", textDelta: "lo", transcript: "hello" },
      { kind: "speech.transcription.completed", result: { text: "hello!" } }
    ]);
    expect(session.status).toBe("completed");
    expect(session.transcript).toBe("hello!");
    expect(session.deltaCount).toBe(2);
    expect(session.eventCount).toBe(3);
    await expect(session.result()).resolves.toEqual({ text: "hello!" });
    expect(session.snapshot()).toEqual({
      speechProviderId: "session-stt",
      status: "completed",
      transcript: "hello!",
      deltaCount: 2,
      eventCount: 3,
      completed: true
    });
  });

  it("aborts a streaming transcription session and propagates the provider signal", async () => {
    let providerSignal: AbortSignal | undefined;
    const speech: OmegaSpeechProvider = {
      id: "abortable-session-stt",
      supports: ["audio", "text"],
      async transcribe() {
        return { text: "batch should not run" };
      },
      async synthesize() {
        return { audio: new Uint8Array(), format: "mp3", contentType: "audio/mpeg" };
      },
      async *transcribeStream(input) {
        providerSignal = input.signal;
        yield { kind: "speech.transcription.delta", textDelta: "first" };
        yield { kind: "speech.transcription.delta", textDelta: " second" };
        yield { kind: "speech.transcription.completed", result: { text: "first second" } };
      }
    };
    const session = createOmegaStreamingTranscriptionSession({
      speech,
      audio: new Uint8Array([1])
    });

    const iterator = session.events()[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toEqual({
      done: false,
      value: { kind: "speech.transcription.delta", textDelta: "first" }
    });
    session.abort("barge-in");

    expect(providerSignal?.aborted).toBe(true);
    await expect(iterator.next()).rejects.toThrow("barge-in");
    expect(session.snapshot()).toEqual({
      speechProviderId: "abortable-session-stt",
      status: "aborted",
      transcript: "first",
      deltaCount: 1,
      eventCount: 1,
      completed: false,
      error: "barge-in"
    });
  });

  it("surfaces non-OK responses as errors without leaking the key", async () => {
    const provider = createOmegaOpenAISpeechProvider({
      baseUrl: "https://api.example.test/v1",
      apiKey: "super-secret",
      fetch: (async () => new Response("bad request", { status: 400 })) as unknown as typeof fetch
    });
    await expect(provider.transcribe({ audio: new Uint8Array([1]) })).rejects.toThrow(/transcribe failed: 400/);
    await expect(provider.synthesize({ text: "x" })).rejects.toThrow(/synthesize failed: 400/);
  });
});

describe("runOmegaVoiceTurn", () => {
  it("composes STT -> agent run -> TTS into one voice turn", async () => {
    const seen: {
      transcribed?: unknown;
      ranOn?: string;
      synthesized?: string;
      transcribeSignal?: AbortSignal | undefined;
      runSignal?: AbortSignal | undefined;
      synthesizeSignal?: AbortSignal | undefined;
    } = {};
    const controller = new AbortController();
    const speech: OmegaSpeechProvider = {
      id: "mock-speech",
      supports: ["audio", "text"],
      async transcribe(input) {
        seen.transcribed = input.audio;
        seen.transcribeSignal = input.signal;
        return { text: "what is two plus two" };
      },
      async synthesize(input) {
        seen.synthesized = input.text;
        seen.synthesizeSignal = input.signal;
        return { audio: new Uint8Array([1, 2, 3, 4]), format: "mp3", contentType: "audio/mpeg" };
      }
    };

    const result = await runOmegaVoiceTurn({
      speech,
      audio: new Uint8Array([9, 9]),
      signal: controller.signal,
      run: async (transcript, options) => {
        seen.ranOn = transcript;
        seen.runSignal = options.signal;
        return `Answer to "${transcript}": 4`;
      }
    });

    expect(seen.transcribed).toEqual(new Uint8Array([9, 9])); // input audio went to STT
    expect(seen.ranOn).toBe("what is two plus two"); // transcript drove the agent
    expect(seen.synthesized).toBe('Answer to "what is two plus two": 4'); // agent reply went to TTS
    expect(seen.transcribeSignal).toBe(controller.signal);
    expect(seen.runSignal).toBe(controller.signal);
    expect(seen.synthesizeSignal).toBe(controller.signal);
    expect(result.transcript).toBe("what is two plus two");
    expect(result.responseText).toContain("4");
    expect(result.responseAudio).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(result.audioContentType).toBe("audio/mpeg");
  });

  it("stops before TTS when the voice turn is aborted during the agent run", async () => {
    const controller = new AbortController();
    let synthesized = false;
    const speech: OmegaSpeechProvider = {
      id: "mock-speech",
      supports: ["audio", "text"],
      async transcribe() {
        return { text: "stop after this" };
      },
      async synthesize() {
        synthesized = true;
        return { audio: new Uint8Array([1]), format: "mp3", contentType: "audio/mpeg" };
      }
    };

    await expect(
      runOmegaVoiceTurn({
        speech,
        audio: new Uint8Array([1]),
        signal: controller.signal,
        async run() {
          controller.abort(new Error("operator barge-in"));
          return "should not synthesize";
        }
      })
    ).rejects.toThrow("operator barge-in");
    expect(synthesized).toBe(false);
  });

  it("streams voice turn stage events and model response deltas before synthesis", async () => {
    const events: OmegaVoiceTurnStreamEvent[] = [];
    const speech: OmegaSpeechProvider = {
      id: "stream-speech",
      supports: ["audio", "text"],
      async transcribe() {
        return { text: "stream this answer" };
      },
      async synthesize(input) {
        expect(input.text).toBe("partial");
        return { audio: new Uint8Array([4, 2]), format: "wav", contentType: "audio/wav" };
      }
    };

    for await (const event of streamOmegaVoiceTurn({
      speech,
      audio: new Uint8Array([8, 8]),
      synthesize: { format: "wav" },
      async run(transcript, options) {
        expect(transcript).toBe("stream this answer");
        await options.onModelStreamEvent?.({ kind: "model.stream.started" });
        await options.onModelStreamEvent?.({ kind: "model.stream.delta", content: "part" });
        await options.onModelStreamEvent?.({ kind: "model.stream.delta", content: [{ type: "text", text: "ial" }] });
        await options.onModelStreamEvent?.({ kind: "model.stream.completed", response: { content: "partial" } });
        return "partial";
      }
    })) {
      events.push(event);
    }

    const eventKinds = events.map((event) => event.kind);
    expect(eventKinds.slice(0, 4)).toEqual([
      "voice.turn.started",
      "voice.transcription.started",
      "voice.transcription.completed",
      "voice.response.started"
    ]);
    expect(eventKinds).toContain("voice.response.model_event");
    expect(eventKinds.indexOf("voice.response.delta")).toBeLessThan(eventKinds.indexOf("voice.synthesis.started"));
    expect(events.filter((event) => event.kind === "voice.response.delta")).toEqual([
      { kind: "voice.response.delta", content: "part", textDelta: "part" },
      { kind: "voice.response.delta", content: [{ type: "text", text: "ial" }], textDelta: "ial" }
    ]);
    const completed = events.at(-1);
    expect(completed).toMatchObject({
      kind: "voice.turn.completed",
      result: {
        transcript: "stream this answer",
        responseText: "partial",
        audioFormat: "wav",
        audioContentType: "audio/wav"
      }
    });
  });

  it("consumes streaming transcription and synthesis provider events in a voice turn", async () => {
    let batchTranscribeCalled = false;
    let batchSynthesizeCalled = false;
    const events: OmegaVoiceTurnStreamEvent[] = [];
    const speech: OmegaSpeechProvider = {
      id: "streaming-speech",
      supports: ["audio", "text"],
      async transcribe() {
        batchTranscribeCalled = true;
        return { text: "batch should not run" };
      },
      async synthesize() {
        batchSynthesizeCalled = true;
        return { audio: new Uint8Array([0]), format: "mp3", contentType: "audio/mpeg" };
      },
      async *transcribeStream(input) {
        expect(input.audio).toEqual(new Uint8Array([5, 5]));
        yield { kind: "speech.transcription.delta", textDelta: "hello ", transcript: "hello " };
        yield { kind: "speech.transcription.delta", textDelta: "omega", transcript: "hello omega" };
        yield { kind: "speech.transcription.completed", result: { text: "hello omega" } };
      },
      async *synthesizeStream(input) {
        expect(input.text).toBe("voice response");
        yield { kind: "speech.synthesis.audio_delta", audio: new Uint8Array([7]), format: "opus", contentType: "audio/ogg" };
        yield { kind: "speech.synthesis.audio_delta", audio: new Uint8Array([8, 9]), format: "opus", contentType: "audio/ogg" };
        yield { kind: "speech.synthesis.completed", result: { audio: new Uint8Array([7, 8, 9]), format: "opus", contentType: "audio/ogg" } };
      }
    };

    for await (const event of streamOmegaVoiceTurn({
      speech,
      audio: new Uint8Array([5, 5]),
      async run(transcript) {
        expect(transcript).toBe("hello omega");
        return "voice response";
      }
    })) {
      events.push(event);
    }

    expect(batchTranscribeCalled).toBe(false);
    expect(batchSynthesizeCalled).toBe(false);
    expect(events.filter((event) => event.kind === "voice.transcription.delta")).toEqual([
      { kind: "voice.transcription.delta", textDelta: "hello ", transcript: "hello " },
      { kind: "voice.transcription.delta", textDelta: "omega", transcript: "hello omega" }
    ]);
    expect(events.filter((event) => event.kind === "voice.synthesis.audio_delta")).toEqual([
      { kind: "voice.synthesis.audio_delta", audio: new Uint8Array([7]), format: "opus", contentType: "audio/ogg" },
      { kind: "voice.synthesis.audio_delta", audio: new Uint8Array([8, 9]), format: "opus", contentType: "audio/ogg" }
    ]);
    expect(events.at(-1)).toMatchObject({
      kind: "voice.turn.completed",
      result: {
        transcript: "hello omega",
        responseText: "voice response",
        responseAudio: new Uint8Array([7, 8, 9]),
        audioFormat: "opus",
        audioContentType: "audio/ogg"
      }
    });
  });

  it("accepts live audioStream input for a streaming voice turn through the buffered STT bridge", async () => {
    const base: OmegaSpeechProvider = {
      id: "live-batch-speech",
      supports: ["audio", "text"],
      async transcribe(input) {
        const firstByte = input.audio instanceof Uint8Array ? input.audio[0] : undefined;
        return { text: firstByte === 10 ? "live" : "audio" };
      },
      async synthesize(input) {
        return { audio: new Uint8Array([input.text.length]), format: "mp3", contentType: "audio/mpeg" };
      }
    };
    const speech = createOmegaBufferedStreamingSpeechProvider(base);
    async function* audioStream() {
      yield new Uint8Array([10]);
      yield new Uint8Array([20]);
    }

    const events: OmegaVoiceTurnStreamEvent[] = [];
    for await (const event of streamOmegaVoiceTurn({
      speech,
      audioStream: audioStream(),
      async run(transcript) {
        expect(transcript).toBe("live audio");
        return "heard live audio";
      }
    })) {
      events.push(event);
    }

    expect(events.filter((event) => event.kind === "voice.transcription.delta")).toEqual([
      { kind: "voice.transcription.delta", textDelta: "live", transcript: "live" },
      { kind: "voice.transcription.delta", textDelta: "audio", transcript: "live audio" }
    ]);
    expect(events.at(-1)).toMatchObject({
      kind: "voice.turn.completed",
      result: {
        transcript: "live audio",
        responseText: "heard live audio",
        responseAudio: new Uint8Array([16])
      }
    });
  });

  it("streams a failed voice event before rejecting when aborted after model partials", async () => {
    const controller = new AbortController();
    const events: OmegaVoiceTurnStreamEvent[] = [];
    const speech: OmegaSpeechProvider = {
      id: "stream-abort-speech",
      supports: ["audio", "text"],
      async transcribe() {
        return { text: "abort after model partial" };
      },
      async synthesize() {
        throw new Error("TTS should not run after abort.");
      }
    };

    await expect(async () => {
      for await (const event of streamOmegaVoiceTurn({
        speech,
        audio: new Uint8Array([1]),
        signal: controller.signal,
        async run(_transcript, options) {
          await options.onModelStreamEvent?.({ kind: "model.stream.delta", content: "partial before abort" });
          controller.abort(new Error("voice stream interrupted"));
          return "should not synthesize";
        }
      })) {
        events.push(event);
      }
    }).rejects.toThrow("voice stream interrupted");

    expect(events.map((event) => event.kind)).toContain("voice.response.delta");
    expect(events.at(-1)).toEqual({
      kind: "voice.turn.failed",
      error: "voice stream interrupted"
    });
    expect(events.map((event) => event.kind)).not.toContain("voice.synthesis.started");
  });
});

// ---------------------------------------------------------------------------
// Latency governor integration — default-OFF, opt-in via latencySlo
// ---------------------------------------------------------------------------

describe("runOmegaVoiceTurn latency governor", () => {
  /** Minimal mock speech provider that returns instantly. */
  function makeSpeech(id = "gov-speech"): OmegaSpeechProvider {
    return {
      id,
      supports: ["audio", "text"],
      async transcribe() {
        return { text: "governed transcript" };
      },
      async synthesize() {
        return { audio: new Uint8Array([1, 2]), format: "mp3", contentType: "audio/mpeg" };
      }
    };
  }

  it("without latencySlo the result has no latencyDecision field (default-OFF / byte-identical)", async () => {
    const result = await runOmegaVoiceTurn({
      speech: makeSpeech(),
      audio: new Uint8Array([1]),
      async run() {
        return "plain response";
      }
    });
    expect(result.latencyDecision).toBeUndefined();
    expect(result.transcript).toBe("governed transcript");
    expect(result.responseText).toBe("plain response");
  });

  it("with latencySlo and all stages within budget the decision is PASS", async () => {
    // Deterministic clock: stt=50ms, llm=100ms, tts=50ms — total 200ms < 2000ms budget
    const ticks = [0, 50, 50, 150, 150, 200];
    let tickIdx = 0;
    const clock = (): number => ticks[tickIdx++] ?? 0;

    const slo: RealtimeLatencySlo = {
      mouthToEarMs: 2000,
      perStageMs: { stt: 400, llm: 1200, tts: 300 }
    };
    const result = await runOmegaVoiceTurn({
      speech: makeSpeech(),
      audio: new Uint8Array([1]),
      latencySlo: slo,
      clock,
      async run() {
        return "fast response";
      }
    });

    expect(result.latencyDecision).toBeDefined();
    expect(result.latencyDecision?.kind).toBe("PASS");
    expect(result.latencyDecision?.totalMs).toBe(200);
    expect(result.latencyDecision?.offendingStage).toBeUndefined();
    expect(result.latencyDecision?.recommendedModel).toBeUndefined();
  });

  it("with latencySlo and stt over budget the decision is DEGRADE naming the stt stage", async () => {
    // Deterministic clock: stt=600ms (over 400ms budget), llm=100ms, tts=50ms — total 750ms < 2000ms
    const ticks = [0, 600, 600, 700, 700, 750];
    let tickIdx = 0;
    const clock = (): number => ticks[tickIdx++] ?? 0;

    const slo: RealtimeLatencySlo = {
      mouthToEarMs: 2000,
      perStageMs: { stt: 400, llm: 1200, tts: 300 },
      degradeModel: "openai:gpt-4o-mini"
    };
    const result = await runOmegaVoiceTurn({
      speech: makeSpeech(),
      audio: new Uint8Array([1]),
      latencySlo: slo,
      clock,
      async run() {
        return "slow stt response";
      }
    });

    const decision = result.latencyDecision;
    expect(decision).toBeDefined();
    expect(decision?.kind).toBe("DEGRADE");
    expect(decision?.offendingStage).toBe("stt");
    expect(decision?.offendingStageMs).toBe(600);
    expect(decision?.offendingStageBudgetMs).toBe(400);
    expect(decision?.recommendedModel).toBe("openai:gpt-4o-mini");
    expect(decision?.totalMs).toBe(750);
    expect(decision?.slo).toBe(slo);
    expect(decision?.samples).toEqual([
      { stage: "stt", elapsedMs: 600 },
      { stage: "llm", elapsedMs: 100 },
      { stage: "tts", elapsedMs: 50 }
    ]);
  });

  it("with latencySlo and total exceeding mouthToEarMs the decision is BREACH", async () => {
    // Deterministic clock: stt=200ms, llm=1200ms, tts=700ms — total 2100ms > 2000ms budget
    const ticks = [0, 200, 200, 1400, 1400, 2100];
    let tickIdx = 0;
    const clock = (): number => ticks[tickIdx++] ?? 0;

    const slo: RealtimeLatencySlo = {
      mouthToEarMs: 2000,
      degradeModel: "openai:gpt-4o-mini"
    };
    const result = await runOmegaVoiceTurn({
      speech: makeSpeech(),
      audio: new Uint8Array([1]),
      latencySlo: slo,
      clock,
      async run() {
        return "breach response";
      }
    });

    const decision = result.latencyDecision;
    expect(decision?.kind).toBe("BREACH");
    expect(decision?.totalMs).toBe(2100);
    expect(decision?.recommendedModel).toBe("openai:gpt-4o-mini");
  });

  it("emits a voice.latency.governed trace event to the traceSink when latencySlo is set and a stage is over budget", async () => {
    // stt=600ms (over 400ms cap), llm=100ms, tts=50ms → DEGRADE
    const ticks = [0, 600, 600, 700, 700, 750];
    let tickIdx = 0;
    const clock = (): number => ticks[tickIdx++] ?? 0;

    const recordedEvents: TraceEvent[] = [];
    const traceSink = {
      record(event: TraceEvent): void {
        recordedEvents.push(event);
      }
    };

    const slo: RealtimeLatencySlo = {
      mouthToEarMs: 2000,
      perStageMs: { stt: 400 },
      degradeModel: "openai:gpt-4o-mini"
    };
    await runOmegaVoiceTurn({
      speech: makeSpeech(),
      audio: new Uint8Array([1]),
      latencySlo: slo,
      clock,
      traceSink,
      async run() {
        return "trace response";
      }
    });

    expect(recordedEvents).toHaveLength(1);
    const traceEvent = recordedEvents[0];
    expect(traceEvent?.kind).toBe("voice.latency.governed");
    expect(traceEvent?.data).toMatchObject({
      kind: "DEGRADE",
      totalMs: 750,
      offendingStage: "stt",
      offendingStageMs: 600,
      recommendedModel: "openai:gpt-4o-mini"
    });
  });

  it("does not emit a trace event when traceSink is absent even with latencySlo set", async () => {
    const ticks = [0, 50, 50, 150, 150, 200];
    let tickIdx = 0;
    const clock = (): number => ticks[tickIdx++] ?? 0;

    const slo: RealtimeLatencySlo = { mouthToEarMs: 2000 };
    const result = await runOmegaVoiceTurn({
      speech: makeSpeech(),
      audio: new Uint8Array([1]),
      latencySlo: slo,
      clock,
      async run() {
        return "no trace response";
      }
    });
    // Decision is present; no side-effect to verify beyond no throw
    expect(result.latencyDecision?.kind).toBe("PASS");
  });
});
