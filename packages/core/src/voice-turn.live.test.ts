import { describe, expect, it } from "vitest";
import { runAgent } from "./framework.js";
import { createOmegaOpenAISpeechProvider, runOmegaVoiceTurn, streamOmegaVoiceTurn, type OmegaSpeechProvider, type OmegaVoiceTurnStreamEvent } from "./index.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * LIVE: a voice turn on every model vendor this machine can reach. The speech steps are a stand-in provider
 * (the "audio" is the question's UTF-8 bytes, and the "synthesized audio" is the answer's), so the only
 * real part is the agent in the middle. Omega must: hand the TRANSCRIPT (not audio) to the agent, return
 * the agent's answer as the text it synthesizes, and stream the stages in order.
 *
 * Real audio in and out, per vendor, through each speech service this machine can reach: a speaches server (see
 * speech-openai-compatible.docker.test.ts) and OpenAI's hosted speech (gpt-4o-mini-transcribe, gpt-4o-mini-tts)
 * when OPENAI_API_KEY is set. The service synthesizes the question and transcribes it, the vendor's model answers,
 * the service speaks the answer, and the answer audio is transcribed again to prove the sound carries the words.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai,anthropic OPENAI_API_KEY=... \
 *     pnpm --filter @omega/core exec vitest run src/voice-turn.live.test.ts
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
console.info(`[voice-turn.live] ${liveMatrixSummary(matrix)}`);

const SPEACHES = process.env.OMEGA_TEST_SPEECH_BASE_URL ?? "http://127.0.0.1:58000/v1";
const speachesUp = await fetch(`${SPEACHES}/models`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
const SPEECH_SERVICES = [
  { name: "speaches", up: speachesUp, make: () => createOmegaOpenAISpeechProvider({ id: "speaches", baseUrl: SPEACHES, transcribeModel: "Systran/faster-whisper-tiny.en", speechModel: "speaches-ai/piper-en_US-amy-low", voice: "amy" }) },
  { name: "OpenAI hosted speech", up: Boolean(process.env.OPENAI_API_KEY), make: () => createOmegaOpenAISpeechProvider({ id: "openai-hosted-speech", baseUrl: "https://api.openai.com/v1", apiKey: process.env.OPENAI_API_KEY!, transcribeModel: "gpt-4o-mini-transcribe", speechModel: "gpt-4o-mini-tts", voice: "alloy" }) }
] as const;
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j += 1) { d[0]![j] = j; }
  for (let i = 1; i <= a.length; i += 1) { for (let j = 1; j <= b.length; j += 1) { d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)); } }
  return d[a.length]![b.length]!;
}
const QUESTION = "Reply with exactly this one word and nothing else: PINEAPPLE";
const speech = (log: string[]): OmegaSpeechProvider => ({
  id: "stand-in",
  supports: ["audio", "text"],
  async transcribe({ audio }) {
    log.push("stt");
    return { text: new TextDecoder().decode(audio as Uint8Array) };
  },
  async synthesize({ text }) {
    log.push(`tts:${text}`);
    return { audio: new TextEncoder().encode(text), format: "wav", contentType: "audio/wav" };
  }
});

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(vendor.title, () => {
    it("transcript -> agent -> synthesis, streamed in stage order", { timeout: 120_000 }, async () => {
      const model = vendor.createModel({ maxCalls: 4 });
      const log: string[] = [];
      const seenByAgent: string[] = [];
      const run = async (transcript: string, options: { signal?: AbortSignal }) => {
        seenByAgent.push(transcript);
        const result = await runAgent({ name: "Voice", instructions: "Answer in one short sentence.", model: model.id }, transcript, { providers: [model], ...(options.signal ? { signal: options.signal } : {}) } as never);
        return String(result.content);
      };

      const events: OmegaVoiceTurnStreamEvent[] = [];
      for await (const event of streamOmegaVoiceTurn({ speech: speech(log), audio: new TextEncoder().encode(QUESTION), run })) events.push(event);

      expect(seenByAgent).toEqual([QUESTION]);
      const done = events.at(-1);
      expect(done?.kind).toBe("voice.turn.completed");
      if (done?.kind !== "voice.turn.completed") return;
      expect(done.result.responseText).toMatch(/pineapple/i);
      expect(new TextDecoder().decode(done.result.responseAudio)).toBe(done.result.responseText);
      const kinds = events.map((e) => e.kind);
      expect(kinds.indexOf("voice.transcription.completed")).toBeLessThan(kinds.indexOf("voice.response.completed"));
      expect(kinds.indexOf("voice.response.completed")).toBeLessThan(kinds.indexOf("voice.synthesis.completed"));
      expect(log).toEqual(["stt", `tts:${done.result.responseText}`]);
      console.info(`[voice-turn.live] ${vendor.vendor}: ${model.calls} call(s)`);
    });

    it("a hang-up during the model call stops the turn before any speech is synthesized", { timeout: 120_000 }, async () => {
      const model = vendor.createModel({ maxCalls: 2 });
      const log: string[] = [];
      const controller = new AbortController();
      await expect(runOmegaVoiceTurn({
        speech: speech(log), audio: new TextEncoder().encode(QUESTION), signal: controller.signal,
        async run(transcript) {
          const pending = runAgent({ name: "Voice", instructions: "Answer in one short sentence.", model: model.id }, transcript, { providers: [model], run: { signal: controller.signal } });
          controller.abort(new Error("caller hung up"));
          return String((await pending).content);
        }
      })).rejects.toThrow("caller hung up");
      expect(log).toEqual(["stt"]);
    });

    for (const service of SPEECH_SERVICES) it.skipIf(!service.up)(`real audio in and out through ${service.name}: spoken question, vendor answer, spoken answer`, { timeout: 240_000 }, async () => {
      const model = vendor.createModel({ maxCalls: 4 });
      const speech = service.make();
      const spoken = await speech.synthesize({ text: "What is the capital of France?", format: "wav" });
      expect(new TextDecoder().decode(spoken.audio.slice(0, 4))).toBe("RIFF");
      const seen: string[] = [];
      const result = await runOmegaVoiceTurn({
        speech, audio: spoken.audio, transcribe: { mimeType: "audio/wav", filename: "question.wav" }, synthesize: { format: "wav" },
        async run(transcript, options) {
          seen.push(transcript);
          const out = await runAgent({ name: "Voice", instructions: "Answer in one short sentence that names the city and the river it stands on.", model: model.id }, transcript, { providers: [model], ...(options.signal ? { signal: options.signal } : {}) } as never);
          return String(out.content);
        }
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.toLowerCase()).toContain("capital");
      expect(seen[0]?.toLowerCase()).toContain("france");
      expect(result.responseText).toMatch(/paris/i);
      expect(new TextDecoder().decode(result.responseAudio.slice(0, 4))).toBe("RIFF");
      expect(result.responseAudio.byteLength).toBeGreaterThan(5_000);
      const heardBack = await speech.transcribe({ audio: result.responseAudio, mimeType: "audio/wav", filename: "answer.wav" });
      // The sound must carry the ANSWER, not the question: some word the answer has and the question lacks is
      // heard back, within two edits (tiny.en mishears letters, not whole words).
      const words = (t: string): string[] => t.toLowerCase().match(/[a-z]{4,}/g) ?? [];
      const asked = new Set(words(seen[0] ?? ""));
      const answerOnly = words(result.responseText).filter((w) => !asked.has(w));
      const heard = words(heardBack.text);
      expect(answerOnly.length, `the answer has a word the question lacks: ${result.responseText}`).toBeGreaterThan(0);
      expect(answerOnly.some((a) => heard.some((h) => editDistance(a, h) <= 2)), `heard "${heardBack.text}" for answer "${result.responseText}"`).toBe(true);
      console.info(`[voice-turn.live] ${vendor.vendor} via ${service.name}: real-audio turn heard "${seen[0]}" answered "${result.responseText}" (${result.responseAudio.byteLength} bytes)`);
    });
  });
}
