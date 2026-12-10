// OmegaVoiceTurnInput.transcribe and synthesize: options passed to each speech call of the turn.
import { createOmegaOpenAISpeechProvider, runOmegaVoiceTurn } from "@omega/core";

export async function main(audio: Uint8Array) {
  return runOmegaVoiceTurn({
    speech: createOmegaOpenAISpeechProvider({ baseUrl: "https://api.openai.com/v1" }),
    audio,
    transcribe: { // (1)
      filename: "caller.ogg",
      mimeType: "audio/ogg",
      language: "pt",
      prompt: "Branch names: Mission, Soma."
    },
    synthesize: { voice: "nova", format: "opus", speed: 1.1 }, // (2)
    run: async (transcript) => `Recebido: ${transcript}`
  });
}
