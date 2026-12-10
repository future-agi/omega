import { readFileSync } from "node:fs";

import { afterAll, describe, expect, it } from "vitest";

import { createOmegaOpenAISpeechProvider, runOmegaVoiceTurn } from "./speech.js";
import { createVertexGeminiProvider, type ServiceAccount } from "./vertex-auth.js";
import { resolveVertexCredentialsPath } from "./vertex-credentials.js";

/**
 * `createOmegaOpenAISpeechProvider` against a REAL local speech server: speaches, an open-source
 * server with the OpenAI audio API (faster-whisper for speech-to-text, Piper for text-to-speech).
 * The test speaks a sentence, transcribes the audio back and checks the words survived; then it
 * streams the synthesis. With Vertex credentials it also runs one whole voice turn with
 * gemini-3.5-flash between the two (one short call).
 *
 *   docker run -d --name omega-speaches -m 2g -p 127.0.0.1:58000:8000 ghcr.io/speaches-ai/speaches:0.9.0-rc.3-cpu
 *   curl -X POST http://127.0.0.1:58000/v1/models/Systran/faster-whisper-tiny.en
 *   curl -X POST http://127.0.0.1:58000/v1/models/speaches-ai/piper-en_US-amy-low
 *   pnpm --filter @omega/core exec vitest run src/speech-openai-compatible.docker.test.ts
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

const words = (text: string) => text.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
const lines: string[] = [];

describe.skipIf(!live)("OpenAI-compatible speech provider against a real speaches server", () => {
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

  it("speaks a sentence and transcribes it back", async () => {
    const spoken = await speech.synthesize({ text: "Where is my order? It was due on Monday.", format: "wav" });
    expect(spoken.format).toBe("wav");
    expect(new TextDecoder().decode(spoken.audio.slice(0, 4))).toBe("RIFF");
    expect(spoken.audio.byteLength).toBeGreaterThan(10_000);

    const heard = await speech.transcribe({ audio: spoken.audio, mimeType: "audio/wav", filename: "question.wav" });
    lines.push(`synthesized: ${spoken.audio.byteLength} bytes of ${spoken.contentType}`);
    lines.push(`transcribed: ${heard.text.trim()}`);
    for (const word of ["where", "order", "monday"]) expect(words(heard.text)).toContain(word);
  }, 120_000);

  it("streams the synthesis as audio deltas and one completed result", async () => {
    let deltas = 0;
    let completedBytes = 0;
    let streamedBytes = 0;
    for await (const event of speech.synthesizeStream!({ text: "Your order ships tomorrow.", format: "wav" })) {
      if (event.kind === "speech.synthesis.audio_delta") {
        deltas += 1;
        streamedBytes += event.audio.byteLength;
      } else {
        completedBytes = event.result.audio.byteLength;
      }
    }
    lines.push(`streamed: ${deltas} audio delta(s), ${completedBytes} bytes in the completed result`);
    expect(deltas).toBeGreaterThan(0);
    expect(completedBytes).toBe(streamedBytes);
  }, 120_000);

  it("rejects an unknown model with the server's status", async () => {
    await expect(speech.transcribe({ audio: new Uint8Array(1024), model: "no-such-model" })).rejects.toThrow(
      /Speech provider speaches transcribe failed: [45]\d\d/
    );
  }, 60_000);

  it.skipIf(VERTEX_CREDS === undefined)("runs one voice turn: real speech in, gemini-3.5-flash, real speech out", async () => {
    const serviceAccount = JSON.parse(readFileSync(VERTEX_CREDS!, "utf8")) as ServiceAccount & { project_id: string };
    const gemini = createVertexGeminiProvider({
      serviceAccount,
      project: serviceAccount.project_id,
      location: "global",
      model: "gemini-3.5-flash",
      reasoningEffort: ""
    });
    const question = await speech.synthesize({ text: "What is the capital of France?", format: "wav" });
    const turn = await runOmegaVoiceTurn({
      speech,
      audio: question.audio,
      transcribe: { mimeType: "audio/wav", filename: "question.wav" },
      synthesize: { format: "wav" },
      run: async (text) => {
        const response = await gemini.generate({
          agent: { id: "voice-desk", name: "Voice desk", instructions: "Answer in one short sentence.", model: "gemini-3.5-flash" },
          tools: [],
          modalities: ["text"],
          messages: [
            { role: "system", content: "Answer in one short sentence." },
            { role: "user", content: text }
          ]
        });
        return typeof response.content === "string" ? response.content : JSON.stringify(response.content);
      }
    });
    lines.push(`voice turn transcript: ${turn.transcript.trim()}`);
    lines.push(`voice turn answer: ${turn.responseText.trim()}`);
    lines.push(`voice turn audio: ${turn.responseAudio.byteLength} bytes of ${turn.audioContentType}`);
    expect(words(turn.transcript)).toContain("france");
    expect(words(turn.responseText)).toContain("paris");
    expect(turn.responseAudio.byteLength).toBeGreaterThan(10_000);
  }, 120_000);
});
