// Real, self-contained FULL agent voice turn: synthesize a spoken question (TTS) -> feed that
// audio into runOmegaVoiceTurn, which transcribes it (STT) -> runs a REAL Omega agent on the
// transcript (LLM, with a tool) -> synthesizes the spoken answer (TTS). Proves the complete
// STT -> LLM -> TTS multimodal loop end-to-end on the live API, no external audio fixture.
// OPENAI_API_KEY is read from the environment and never printed. OMEGA_ENV_FILE is optional.
import { createOmega, agent, tool, jsonObjectSchema, createOmegaOpenAISpeechProvider, runOmegaVoiceTurn } from "@omega/core";
import { createOmegaChatModelProvider } from "../packages/model-chat-provider/dist/index.js";
import { loadOptionalEnvFile } from "./load-env.mjs";

loadOptionalEnvFile();
if (!process.env.OPENAI_API_KEY) {
  console.error("NO OPENAI_API_KEY; cannot run real voice turn.");
  process.exit(2);
}

const baseUrl = process.env.OPENAI_BASE_URL ?? process.env.OMEGA_MODEL_BASE_URL ?? "https://api.openai.com/v1";
const speech = createOmegaOpenAISpeechProvider({
  baseUrl,
  apiKey: process.env.OPENAI_API_KEY,
  speechModel: "gpt-4o-mini-tts",
  transcribeModel: "gpt-4o-mini-transcribe",
  voice: "alloy"
});
const model = process.env.OMEGA_MODEL ?? "gpt-6-luna";
// On Chat Completions, OpenAI takes tools from a GPT-6 model only with its reasoning off.
const reasoning = model.startsWith("gpt-6") ? { reasoningEffort: "none" } : {};
const provider = createOmegaChatModelProvider({ id: "openai-chat", model, baseUrl, apiKey: process.env.OPENAI_API_KEY, ...reasoning });
const add = tool({
  name: "add",
  description: "Add two integers and return their sum.",
  inputSchema: jsonObjectSchema({ a: "number", b: "number" }),
  async execute({ a, b }) {
    return { sum: Number(a) + Number(b) };
  }
});
const mathAgent = agent({
  id: "voice-math",
  name: "Voice Math",
  instructions: "Answer the spoken question. For arithmetic you MUST use the add tool, then reply with just the number.",
  model: provider.id,
  tools: [add],
  sandbox: "none"
});
const omega = createOmega({ providers: [provider], agents: [mathAgent], defaultAgent: "voice-math" });

const question = "What is twenty seven plus fifteen? Reply with only the number.";
const startedAt = Date.now();
try {
  // Synthesize the spoken question to get real input audio (no external fixture).
  const questionAudio = await speech.synthesize({ text: question, format: "wav" });
  const turn = await runOmegaVoiceTurn({
    speech,
    audio: questionAudio.audio,
    transcribe: { filename: "question.wav", mimeType: "audio/wav" },
    synthesize: { format: "wav" },
    run: async (transcript) => {
      const result = await omega.run(transcript);
      return typeof result.content === "string" ? result.content : JSON.stringify(result.content);
    }
  });
  console.log(JSON.stringify({
    durationMs: Date.now() - startedAt,
    transcript: turn.transcript,
    responseText: turn.responseText,
    responseAudioBytes: turn.responseAudio.length,
    responseAudioContentType: turn.audioContentType,
    heardQuestion: /27|twenty\s*seven/i.test(turn.transcript) && /15|fifteen/i.test(turn.transcript),
    answeredCorrectly: /\b42\b/.test(turn.responseText),
    spokeAnswer: turn.responseAudio.length > 0
  }, null, 2));
  const ok = /\b42\b/.test(turn.responseText) && turn.responseAudio.length > 0;
  process.exit(ok ? 0 : 3);
} catch (error) {
  console.error("REAL VOICE TURN FAILED:", error?.message ?? error);
  process.exit(1);
}
