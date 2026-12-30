// Voice agent tutorial, step 5: stream the turn. The caller's screen shows the answer while the
// model writes it, and each sentence is spoken as soon as it is written, not after the whole answer.
import { streamOmegaVoiceTurn } from "@future-agi/omega-core";
import { answer } from "./branch-desk.ts";
import { HEAR, SPEAK, createSpeech } from "./voice-turn.ts";

export interface CallScreen {
  status(stage: string): void;
  caption(text: string): void;
  play(audio: Uint8Array): void;
}

export async function streamCall(audio: Uint8Array, screen: CallScreen, speech = createSpeech()) {
  const events = streamOmegaVoiceTurn({
    speech,
    audio,
    transcribe: HEAR,
    synthesize: SPEAK,
    synthesisSegmentation: "sentence", // (2)
    run: async (transcript, { signal, onModelStreamEvent }) => {
      const result = await answer(transcript, {
        ...(signal ? { signal } : {}),
        ...(onModelStreamEvent ? { onModelStreamEvent } : {}) // (1)
      });
      return String(result.content);
    }
  });
  for await (const event of events) {
    if (event.kind === "voice.transcription.started") screen.status("listening");
    if (event.kind === "voice.response.started") screen.status("thinking");
    if (event.kind === "voice.response.delta") screen.caption(event.textDelta); // (3)
    if (event.kind === "voice.synthesis.segment.started") screen.status(`speaking sentence ${event.segmentIndex + 1}`);
    if (event.kind === "voice.synthesis.segment.completed") screen.play(event.audio); // (4)
    if (event.kind === "voice.turn.completed") return event.result; // (5)
  }
  throw new Error("The voice turn ended without a result.");
}

export async function main(audio: Uint8Array) {
  const screen: CallScreen = {
    status: (stage) => console.log(`[${stage}]`),
    caption: (text) => console.log(`caption: ${JSON.stringify(text)}`),
    play: (chunk) => console.log(`play: ${chunk.byteLength} bytes`)
  };
  const result = await streamCall(audio, screen);
  console.log(`said: ${result.responseText}`);
  return result;
}
