// One voice turn: speech-to-text, an agent, text-to-speech. OpenAI's audio API does both speech
// steps, so one key covers the whole turn.
import { createOmegaOpenAISpeechProvider, runAgent, runOmegaVoiceTurn } from "@omega/core";

export async function main(audio: Uint8Array) {
  const speech = createOmegaOpenAISpeechProvider({
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY ?? "" // (1)
  });
  const turn = await runOmegaVoiceTurn({
    speech,
    audio, // (2)
    transcribe: { mimeType: "audio/wav", language: "en" },
    run: async (transcript, { signal }) => { // (3)
      const result = await runAgent(
        {
          name: "Branch desk",
          instructions: "You answer callers about branch opening hours in one sentence.",
          model: "openai:gpt-4o-mini"
        },
        transcript,
        signal !== undefined ? { run: { signal } } : {}
      );
      return String(result.content);
    },
    synthesize: { voice: "alloy", format: "wav" } // (4)
  });
  console.log(`heard: ${turn.transcript}`);
  const bytes = turn.responseAudio.byteLength;
  console.log(`said: ${turn.responseText} (${bytes} bytes of ${turn.audioContentType})`);
  return turn;
}
