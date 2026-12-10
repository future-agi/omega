// Your own speech provider: an object with transcribe and synthesize that call your speech service.
// This one talks to a service with its own small HTTP API; any vendor fits the same shape.
import { runOmegaVoiceTurn, type OmegaSpeechProvider } from "@omega/core";

export function createLocalSpeechProvider(baseUrl: string): OmegaSpeechProvider {
  return {
    id: "local-speech", // (1)
    supports: ["audio", "text"], // (2)
    async transcribe({ audio, language, signal }) { // (3)
      const response = await fetch(`${baseUrl}/stt?lang=${language ?? "auto"}`, {
        method: "POST",
        body: audio instanceof Blob ? audio : new Blob([audio as BlobPart]),
        ...(signal !== undefined ? { signal } : {})
      });
      if (!response.ok) throw new Error(`local-speech stt failed: ${response.status}`);
      const { text } = (await response.json()) as { text: string };
      return { text };
    },
    async synthesize({ text, voice, signal }) { // (4)
      const response = await fetch(`${baseUrl}/tts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, voice: voice ?? "default" }),
        ...(signal !== undefined ? { signal } : {})
      });
      if (!response.ok) throw new Error(`local-speech tts failed: ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { audio: bytes, format: "wav", contentType: "audio/wav" };
    }
  };
}

export async function main(baseUrl = "http://127.0.0.1:8080", audio = new Uint8Array()) {
  const turn = await runOmegaVoiceTurn({
    speech: createLocalSpeechProvider(baseUrl),
    audio,
    transcribe: { language: "en" },
    synthesize: { voice: "calm" },
    run: async (transcript) => `You asked: ${transcript}` // (5)
  });
  return turn;
}
