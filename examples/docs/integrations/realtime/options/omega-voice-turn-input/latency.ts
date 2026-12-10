// OmegaVoiceTurnInput.latencySlo, clock and traceSink: time each stage and get a verdict.
import {
  InMemoryTraceSink,
  createOmegaOpenAISpeechProvider,
  runOmegaVoiceTurn
} from "@omega/core";

export async function main(audio: Uint8Array, clock: () => number = Date.now) {
  const traceSink = new InMemoryTraceSink();
  const turn = await runOmegaVoiceTurn({
    speech: createOmegaOpenAISpeechProvider({ baseUrl: "https://api.openai.com/v1" }),
    audio,
    run: async (transcript) => `Noted: ${transcript}`,
    latencySlo: { // (1)
      mouthToEarMs: 1500,
      perStageMs: { stt: 300, llm: 800, tts: 300 },
      degradeModel: "openai:gpt-4o-mini"
    },
    clock, // (2)
    traceSink // (3)
  });
  return { decision: turn.latencyDecision, events: traceSink.events.map((event) => event.data) };
}
