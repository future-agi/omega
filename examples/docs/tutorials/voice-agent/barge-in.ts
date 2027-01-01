// Voice agent tutorial, step 4: let the caller interrupt. When new audio arrives, the turn still in
// progress is aborted, so the agent never answers a question the caller has moved past.
import { runOmegaVoiceTurn } from "@future-agi/omega-core";
import { answer } from "./branch-desk.ts";
import { HEAR, SPEAK, createSpeech } from "./voice-turn.ts";

export function createInterruptibleLine(speech = createSpeech()) {
  let current: AbortController | undefined;
  return {
    hear(audio: Uint8Array) {
      current?.abort(new Error("the caller spoke again")); // (1)
      const turn = new AbortController();
      current = turn;
      return runOmegaVoiceTurn({
        speech,
        audio,
        transcribe: HEAR,
        synthesize: SPEAK,
        signal: turn.signal, // (2)
        run: async (transcript, { signal }) => {
          const result = await answer(transcript, signal !== undefined ? { signal } : {}); // (3)
          return String(result.content);
        }
      });
    }
  };
}

export async function main(first: Uint8Array, second: Uint8Array) {
  const line = createInterruptibleLine();
  const turns = [line.hear(first), line.hear(second)]; // (4)
  const outcomes = await Promise.allSettled(turns);
  outcomes.forEach((outcome, index) => {
    const what = outcome.status === "fulfilled"
      ? `said: ${outcome.value.responseText}`
      : `interrupted: ${(outcome.reason as Error).message}`;
    console.log(`turn ${index + 1} ${what}`);
  });
  return outcomes;
}
