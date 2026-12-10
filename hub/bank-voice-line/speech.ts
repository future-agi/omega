// A stand-in speech provider with the OmegaSpeechProvider shape. "Audio" is the UTF-8 bytes of the words,
// so a recording of what a caller said transcribes to those words and a spoken reply is its own bytes.
import type { OmegaSpeechProvider } from "@omega/core";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What a microphone capture of `words` looks like to the stand-in. */
export const recordUtterance = (words: string): Uint8Array => encoder.encode(words);

export function standInSpeech(): OmegaSpeechProvider & { spoken: string[] } {
  const spoken: string[] = [];
  return {
    id: "stand-in-speech",
    supports: ["audio", "text"],
    spoken,
    transcribe: async ({ audio }) => ({ text: decoder.decode(audio instanceof Blob ? new Uint8Array(await audio.arrayBuffer()) : audio) }),
    synthesize: async ({ text }) => {
      spoken.push(text);
      return { audio: encoder.encode(text), format: "wav", contentType: "audio/wav" };
    }
  };
}
