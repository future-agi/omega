// OmegaVoiceTurnInput.signal: a caller who talks over the answer aborts the turn before it speaks.
import { createOmegaOpenAISpeechProvider, runOmegaVoiceTurn } from "@omega/core";

export async function main(audio: Uint8Array) {
  const bargeIn = new AbortController();
  const stages: string[] = [];
  const outcome = await runOmegaVoiceTurn({
    speech: createOmegaOpenAISpeechProvider({ baseUrl: "https://api.openai.com/v1" }),
    audio,
    signal: bargeIn.signal, // (1)
    run: async (transcript, { signal }) => {
      stages.push(`run sees the signal: ${signal === bargeIn.signal}`); // (2)
      bargeIn.abort(new Error("caller spoke again")); // (3)
      return `Noted: ${transcript}`;
    }
  }).then(() => "spoke", (error: Error) => `aborted: ${error.message}`);
  return { outcome, stages };
}
