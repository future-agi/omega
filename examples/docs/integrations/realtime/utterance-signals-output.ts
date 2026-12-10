// The command behind the live conversation page's utterance output block: utterance-signals.ts fed a
// stand-in microphone (one question, then silence) and a stand-in speech provider that counts its calls.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/utterance-signals-output.ts
import type { OmegaSpeechProvider } from "@omega/core";
import { micFrames } from "./mic-frames.ts";
import { main as listen } from "./utterance-signals.ts";

export const CALLER = [["silence", 300], ["speech", 900], ["silence", 1500]] as const;

export async function main() {
  let transcriptions = 0;
  const speech: OmegaSpeechProvider = {
    id: "stand-in-speech",
    supports: ["audio", "text"],
    transcribe: async () => {
      transcriptions += 1;
      return { text: "When do you open on Sundays?" };
    },
    synthesize: async () => ({ audio: new Uint8Array(), format: "wav", contentType: "audio/wav" })
  };
  const frames = micFrames(CALLER);
  const result = await listen(speech, frames);
  console.log(`${frames.length} frames of 20 ms, ${transcriptions} transcription`);
  return { ...result, transcriptions, frames: frames.length };
}

if (process.argv[1] === import.meta.filename) await main();
