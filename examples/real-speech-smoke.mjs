// Real, self-contained multimodal speech proof: synthesize text -> audio (TTS), then
// transcribe that audio -> text (STT), and assert the round-trip recovered the words.
// This proves Omega's speech provider against the real OpenAI audio API end-to-end with NO
// external audio fixture (TTS generates the audio that STT consumes). The OPENAI_API_KEY is
// read from the environment and never printed. Set OMEGA_ENV_FILE to load a file explicitly.
import { createOmegaOpenAISpeechProvider } from "@omega/core";
import { loadOptionalEnvFile } from "./load-env.mjs";

loadOptionalEnvFile();
if (!process.env.OPENAI_API_KEY) {
  console.error("NO OPENAI_API_KEY; cannot run real speech smoke.");
  process.exit(2);
}

const speech = createOmegaOpenAISpeechProvider({
  baseUrl: process.env.OPENAI_BASE_URL ?? process.env.OMEGA_MODEL_BASE_URL ?? "https://api.openai.com/v1",
  apiKey: process.env.OPENAI_API_KEY,
  speechModel: "gpt-4o-mini-tts",
  transcribeModel: "gpt-4o-mini-transcribe",
  voice: "alloy"
});

const phrase = "The quick brown fox jumps over the lazy dog.";
const startedAt = Date.now();
try {
  const tts = await speech.synthesize({ text: phrase, format: "wav" });
  const stt = await speech.transcribe({ audio: tts.audio, filename: "roundtrip.wav", mimeType: "audio/wav" });
  const normalized = stt.text.toLowerCase();
  const recovered = ["quick", "brown", "fox", "lazy", "dog"].filter((w) => normalized.includes(w));
  console.log(JSON.stringify({
    durationMs: Date.now() - startedAt,
    audioBytes: tts.audio.length,
    audioContentType: tts.contentType,
    transcript: stt.text,
    keywordsRecovered: `${recovered.length}/5`,
    roundTripOk: recovered.length >= 4
  }, null, 2));
  process.exit(recovered.length >= 4 ? 0 : 3);
} catch (error) {
  console.error("REAL SPEECH SMOKE FAILED:", error?.message ?? error);
  process.exit(1);
}
