// Voice agent tutorial, step 2: give the agent a voice. One voice turn is speech-to-text, the
// agent, then text-to-speech, and OpenAI's audio API does both speech steps.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createOmegaOpenAISpeechProvider, runOmegaVoiceTurn } from "@future-agi/omega-core";
import { answer } from "./branch-desk.ts";

export function createSpeech() {
  return createOmegaOpenAISpeechProvider({
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY ?? "" // (1)
  });
}

export const HEAR = { mimeType: "audio/wav", language: "en" } as const;
export const SPEAK = { voice: "alloy", format: "wav" } as const;

export async function takeCall(audio: Uint8Array, speech = createSpeech(), model?: string) {
  return runOmegaVoiceTurn({
    speech,
    audio, // (2)
    transcribe: HEAR,
    run: async (transcript, { signal }) => { // (3)
      const result = await answer(transcript, {
        ...(model !== undefined ? { model } : {}),
        ...(signal !== undefined ? { signal } : {})
      });
      return String(result.content);
    },
    synthesize: SPEAK
  });
}

export async function main(audio: Uint8Array, model?: string) {
  const turn = await takeCall(audio, createSpeech(), model);
  console.log(`heard: ${turn.transcript}`);
  const bytes = turn.responseAudio.byteLength;
  console.log(`said: ${turn.responseText} (${bytes} bytes of ${turn.audioContentType})`);
  return turn;
}

/** `voice-turn.ts [recording.wav] [vendor:model]`: answers into answer.wav beside the recording. */
export async function fromCommandLine([recording = "question.wav", model]: string[]) { // (4)
  const turn = await main(await readFile(recording), model);
  await writeFile(join(dirname(recording), "answer.wav"), turn.responseAudio);
  return turn;
}

if (process.argv[1] === import.meta.filename) await fromCommandLine(process.argv.slice(2));
