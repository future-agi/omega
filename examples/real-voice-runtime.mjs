// Real, self-contained proof that the BASE runtime is voice-native: configure createOmega with a
// speechProvider, synthesize a spoken question (TTS) to real audio, then call omega.run() with an
// AUDIO input content-part — the runtime auto-transcribes it (STT) before the LLM call, the agent
// uses its tool, and answers. Proves STT->LLM is native to omega.run (no helper), on the live API.
// OPENAI_API_KEY is read from the environment, never printed. OMEGA_ENV_FILE is optional.
import { createOmega, agent, tool, jsonObjectSchema, createOmegaOpenAISpeechProvider } from "@omega/core";
import { createOmegaChatModelProvider } from "../packages/model-chat-provider/dist/index.js";
import { loadOptionalEnvFile } from "./load-env.mjs";

loadOptionalEnvFile();
if (!process.env.OPENAI_API_KEY) {
  console.error("NO OPENAI_API_KEY; cannot run real voice-runtime proof.");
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
const voiceAgent = agent({
  id: "voice-runtime-math",
  name: "Voice Runtime Math",
  instructions: "Answer the spoken question. For arithmetic you MUST use the add tool, then reply with just the number.",
  model: provider.id,
  tools: [add],
  sandbox: "none"
});
// speechProvider on the app makes omega.run() natively accept audio input parts.
const omega = createOmega({ providers: [provider], agents: [voiceAgent], defaultAgent: "voice-runtime-math", speechProvider: speech });

const startedAt = Date.now();
try {
  const questionAudio = await speech.synthesize({ text: "What is twenty seven plus fifteen? Reply with only the number.", format: "wav" });
  const base64 = Buffer.from(questionAudio.audio).toString("base64");
  const result = await omega.run({ input: [{ type: "audio", data: base64, mimeType: "audio/wav" }] });
  const content = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
  console.log(JSON.stringify({
    durationMs: Date.now() - startedAt,
    response: content,
    answeredCorrectly: /\b42\b/.test(content),
    nativeAudioInput: true
  }, null, 2));
  process.exit(/\b42\b/.test(content) ? 0 : 3);
} catch (error) {
  console.error("REAL VOICE-RUNTIME PROOF FAILED:", error?.message ?? error);
  process.exit(1);
}
