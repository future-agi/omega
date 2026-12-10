import { readFileSync } from "node:fs";

import { afterAll, describe, expect, it } from "vitest";

import { runAgent } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import {
  createOmegaBufferedStreamingSpeechProvider,
  createOmegaOpenAISpeechProvider,
  streamOmegaVoiceTurn,
  type OmegaSpeechProvider,
  type OmegaVoiceTurnStreamInput
} from "./speech.js";
import { createOmegaUtteranceBuffer } from "./speech-utterance-buffer.js";
import { decodeOmegaPcmWav, encodeOmegaPcmWav, omegaPcmBytesPerSecond } from "./speech-wav.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { ContentPart, ModelProvider, ModelStreamEvent } from "./types.js";
import { createVertexGeminiProvider, type ServiceAccount } from "./vertex-auth.js";
import { resolveVertexCredentialsPath } from "./vertex-credentials.js";

/**
 * The streamed voice turn and the utterance buffer against a REAL local speech server: speaches
 * (faster-whisper for speech-to-text, Piper for text-to-speech). It times the first audio of a turn
 * spoken sentence by sentence against one spoken after the whole answer, and checks that a stream of
 * 20 ms PCM frames is transcribed once per utterance and still understood. With Vertex credentials it
 * also speaks a real gemini-3.5-flash stream sentence by sentence (one short call).
 *
 *   docker run -d --name omega-speaches -m 2g -p 127.0.0.1:58000:8000 ghcr.io/speaches-ai/speaches:0.9.0-rc.3-cpu
 *   curl -X POST http://127.0.0.1:58000/v1/models/Systran/faster-whisper-tiny.en
 *   curl -X POST http://127.0.0.1:58000/v1/models/speaches-ai/piper-en_US-amy-low
 *   pnpm --filter @omega/core exec vitest run src/speech-streaming.docker.test.ts
 *   # plus one Vertex call: OMEGA_VERTEX_CREDS=<service-account.json> before the command
 *
 * Skipped (an honest report, not a pass) when no server answers. OMEGA_TEST_SPEECH_BASE_URL,
 * OMEGA_TEST_SPEECH_STT_MODEL, OMEGA_TEST_SPEECH_TTS_MODEL and OMEGA_TEST_SPEECH_VOICE override
 * the defaults.
 */

const BASE_URL = process.env.OMEGA_TEST_SPEECH_BASE_URL ?? "http://127.0.0.1:58000/v1";
const STT_MODEL = process.env.OMEGA_TEST_SPEECH_STT_MODEL ?? "Systran/faster-whisper-tiny.en";
const TTS_MODEL = process.env.OMEGA_TEST_SPEECH_TTS_MODEL ?? "speaches-ai/piper-en_US-amy-low";
const VOICE = process.env.OMEGA_TEST_SPEECH_VOICE ?? "amy";

async function reachable(): Promise<boolean> {
  try {
    const response = await fetch(`${BASE_URL}/models`, { signal: AbortSignal.timeout(1500) });
    return response.ok;
  } catch {
    return false;
  }
}
const live = await reachable();
const VERTEX_CREDS = resolveVertexCredentialsPath();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const words = (text: string) => text.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
const lines: string[] = [];

/** Wrap a speech provider so it counts its transcriptions. */
function counted(speech: OmegaSpeechProvider) {
  let transcriptions = 0;
  const provider: OmegaSpeechProvider = {
    ...speech,
    transcribe: (input) => {
      transcriptions += 1;
      return speech.transcribe(input);
    }
  };
  return { provider, count: () => transcriptions };
}

/** A scripted model that streams its reply word by word, one word every `wordMs`. */
function slowStreamingModel(reply: string, wordMs: number): ModelProvider {
  const scripted = scriptedModel({ id: "scripted-voice", stream: true, turns: [reply, reply] });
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

describe.skipIf(!live)("streamed voice turns against a real speaches server", () => {
  const speech = createOmegaOpenAISpeechProvider({
    id: "speaches",
    baseUrl: BASE_URL,
    transcribeModel: STT_MODEL,
    speechModel: TTS_MODEL,
    voice: VOICE
  });

  afterAll(() => {
    // eslint-disable-next-line no-console
    console.log(lines.join("\n"));
  });

  async function timeTurn(model: ModelProvider, segmentation: OmegaVoiceTurnStreamInput["synthesisSegmentation"], question: string) {
    // Timed from the transcript, when the model starts: the part streaming can shorten.
    let started = performance.now();
    let firstAudioMs: number | undefined;
    let modelDoneMs = 0;
    let segments = 0;
    let result: { responseText: string; responseAudio: Uint8Array } | undefined;
    for await (const event of streamOmegaVoiceTurn({
      speech,
      audio: (await speech.synthesize({ text: question, format: "wav" })).audio,
      transcribe: { mimeType: "audio/wav", filename: "question.wav" },
      synthesize: { format: "wav" },
      ...(segmentation !== undefined ? { synthesisSegmentation: segmentation } : {}),
      run: async (transcript, { onModelStreamEvent }) => {
        const answer = await runAgent(
          { name: "Voice desk", instructions: "Answer in two short sentences.", model: model.id },
          transcript,
          { providers: [model], run: onModelStreamEvent !== undefined ? { onModelStreamEvent } : {} }
        );
        return String(answer.content);
      }
    })) {
      if (event.kind === "voice.response.started") started = performance.now();
      if (event.kind === "voice.synthesis.audio_delta" && firstAudioMs === undefined) firstAudioMs = performance.now() - started;
      if (event.kind === "voice.response.completed") modelDoneMs = performance.now() - started;
      if (event.kind === "voice.synthesis.segment.started") segments += 1;
      if (event.kind === "voice.turn.completed") result = event.result;
    }
    return { firstAudioMs: firstAudioMs!, modelDoneMs, segments, result: result! };
  }

  it("speaks the first sentence while a streaming model is still writing", async () => {
    const reply = "Your order left our warehouse this morning. It should reach you by Friday afternoon at the latest.";
    const question = "Where is my order?";
    const sentence = await timeTurn(slowStreamingModel(reply, 60), "sentence", question);
    const whole = await timeTurn(slowStreamingModel(reply, 60), "response", question);
    lines.push(`sentence mode: first audio at ${Math.round(sentence.firstAudioMs)} ms, model done at ${Math.round(sentence.modelDoneMs)} ms, ${sentence.segments} segments`);
    lines.push(`response mode: first audio at ${Math.round(whole.firstAudioMs)} ms, model done at ${Math.round(whole.modelDoneMs)} ms`);
    expect(sentence.segments).toBe(2);
    expect(sentence.firstAudioMs).toBeLessThan(sentence.modelDoneMs);
    expect(whole.firstAudioMs).toBeGreaterThanOrEqual(whole.modelDoneMs);
    expect(sentence.firstAudioMs).toBeLessThan(whole.firstAudioMs);

    // The two sentences' WAV files are joined into one WAV file that still transcribes to both.
    const joined = decodeOmegaPcmWav(sentence.result.responseAudio);
    expect(joined).toBeDefined();
    const heard = await speech.transcribe({ audio: sentence.result.responseAudio, mimeType: "audio/wav", filename: "answer.wav" });
    lines.push(`joined answer: ${sentence.result.responseAudio.byteLength} bytes of WAV at ${joined!.format.sampleRate} Hz; transcribed: ${heard.text.trim()}`);
    for (const word of ["order", "warehouse", "friday"]) expect(words(heard.text)).toContain(word);
  }, 180_000);

  async function questionFrames(text: string) {
    const spoken = decodeOmegaPcmWav((await speech.synthesize({ text, format: "wav" })).audio)!;
    const frameBytes = (omegaPcmBytesPerSecond(spoken.format) / 1000) * 20;
    const frames: Uint8Array[] = [];
    for (let offset = 0; offset < spoken.data.byteLength; offset += frameBytes) frames.push(spoken.data.slice(offset, offset + frameBytes));
    return { frames, format: spoken.format };
  }

  it("transcribes 20 ms PCM frames once per utterance with the utterance buffer", async () => {
    const { frames, format } = await questionFrames("Where is my order? It was due on Monday.");
    const { provider, count } = counted(speech);
    const buffer = createOmegaUtteranceBuffer({ pcm: format, speech: provider, minSilenceMs: 0 });
    let transcript = "";
    for (const [index, frame] of frames.entries()) {
      const utterance = await buffer.append(frame, { final: index === frames.length - 1 });
      if (utterance?.transcript !== undefined) transcript = utterance.transcript;
    }
    lines.push(`utterance buffer: ${frames.length} frames of 20 ms at ${format.sampleRate} Hz, ${count()} transcription: ${transcript.trim()}`);
    expect(count()).toBe(1);
    for (const word of ["where", "order", "monday"]) expect(words(transcript)).toContain(word);
  }, 120_000);

  it("a microphone stream that pauses and ends in silence is two utterances, two transcriptions, and nothing for the silence", async () => {
    const first = await questionFrames("Where is my order?");
    const second = await questionFrames("It was due on Monday.");
    const format = first.format;
    const silence = (ms: number) => Array.from({ length: ms / 20 }, () => new Uint8Array((omegaPcmBytesPerSecond(format) / 1000) * 20));
    const stream = [...silence(400), ...first.frames, ...silence(800), ...second.frames, ...silence(1500)];
    async function* mic() {
      for (const frame of stream) yield frame;
    }
    const { provider, count } = counted(speech);
    const buffered = createOmegaBufferedStreamingSpeechProvider(provider, { utterance: { pcm: format } });
    const deltas: string[] = [];
    for await (const event of buffered.transcribeStream!({ audioStream: mic() })) {
      if (event.kind === "speech.transcription.delta") deltas.push(event.textDelta);
    }
    const transcript = deltas.join(" ").replace(/\s+/g, " ").trim();
    lines.push(`buffered provider, ${stream.length} frames with a pause and 1500 ms of trailing silence: ${count()} transcriptions -> "${transcript}"`);
    expect(count()).toBe(2);
    for (const word of ["where", "order", "monday"]) expect(words(transcript)).toContain(word);
    expect(transcript).not.toMatch(/\.\s*\.\s*$/);
  }, 120_000);

  it("the runtime joins raw PCM frames whose media type names the rate into one WAV request", async () => {
    const { frames, format } = await questionFrames("Where is my order?");
    const mimeType = `audio/pcm;rate=${format.sampleRate}`;
    const parts: ContentPart[] = frames.map((frame) => ({ type: "audio", data: Buffer.from(frame).toString("base64"), mimeType }));
    const { provider, count } = counted(speech);
    const model = scriptedModel({ id: "pcm-model", turns: ["ok"] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), speechProvider: provider });
    await runtime.run({ id: "desk", name: "Desk", instructions: "Answer.", model: "pcm-model", tools: [] }, { input: parts, sessionId: "frames-raw-pcm" });
    const user = model.requests[0]!.messages.find((message) => message.role === "user")!;
    const text = (user.content as ContentPart[]).map((part) => (part.type === "text" ? part.text : "")).join(" ").trim();
    lines.push(`runtime, ${parts.length} raw PCM frames (${mimeType}): ${count()} call -> "${text}"`);
    expect(count()).toBe(1);
    for (const word of ["where", "order"]) expect(words(text)).toContain(word);
  }, 120_000);

  it("the runtime transcribes a turn of 20 ms WAV frames once; part mode makes one call per frame", async () => {
    const { frames, format } = await questionFrames("Where is my order?");
    const parts: ContentPart[] = frames.map((frame) => ({ type: "audio", data: Buffer.from(encodeOmegaPcmWav(frame, format)).toString("base64"), mimeType: "audio/wav" }));
    const heard = async (audioPartTranscription: "utterance" | "part") => {
      const { provider, count } = counted(speech);
      const model = scriptedModel({ id: "frames-model", turns: ["ok"] });
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), speechProvider: provider, audioPartTranscription });
      await runtime.run({ id: "desk", name: "Desk", instructions: "Answer.", model: "frames-model", tools: [] }, { input: parts, sessionId: `frames-${audioPartTranscription}` });
      const user = model.requests[0]!.messages.find((message) => message.role === "user")!;
      const text = (user.content as ContentPart[]).map((part) => (part.type === "text" ? part.text : "")).join(" ").replace(/\s+/g, " ").trim();
      return { calls: count(), text };
    };
    const utterance = await heard("utterance");
    const part = await heard("part");
    lines.push(`runtime, ${parts.length} WAV frames: utterance mode ${utterance.calls} call -> "${utterance.text}"; part mode ${part.calls} calls -> "${part.text.slice(0, 80)}"`);
    expect(utterance.calls).toBe(1);
    expect(part.calls).toBe(parts.length);
    for (const word of ["where", "order"]) expect(words(utterance.text)).toContain(word);
  }, 180_000);

  it.skipIf(VERTEX_CREDS === undefined)("speaks a real gemini-3.5-flash stream sentence by sentence", async () => {
    const serviceAccount = JSON.parse(readFileSync(VERTEX_CREDS!, "utf8")) as ServiceAccount & { project_id: string };
    const gemini = createVertexGeminiProvider({
      serviceAccount,
      project: serviceAccount.project_id,
      location: "global",
      model: "gemini-3.5-flash",
      reasoningEffort: ""
    });
    const turn = await timeTurn(gemini, "sentence", "What is the capital of France, and which river runs through it?");
    lines.push(`gemini-3.5-flash, sentence mode: first audio at ${Math.round(turn.firstAudioMs)} ms, model done at ${Math.round(turn.modelDoneMs)} ms, ${turn.segments} segment(s): ${turn.result.responseText.trim()}`);
    expect(words(turn.result.responseText)).toContain("paris");
    expect(turn.segments).toBeGreaterThanOrEqual(1);
    expect(decodeOmegaPcmWav(turn.result.responseAudio)).toBeDefined();
  }, 180_000);
});
