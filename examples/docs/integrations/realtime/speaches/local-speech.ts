// speaches page: the OpenAI-compatible speech provider pointed at a speaches server on this machine.
// It speaks a sentence and transcribes the audio back, so both models run.
import { createOmegaOpenAISpeechProvider } from "@omega/core";

export function localSpeech(baseUrl = "http://127.0.0.1:58000/v1") {
  return createOmegaOpenAISpeechProvider({
    id: "speaches",
    baseUrl, // (1)
    transcribeModel: "Systran/faster-whisper-tiny.en", // (2)
    speechModel: "speaches-ai/piper-en_US-amy-low", // (3)
    voice: "amy"
  });
}

export async function main(baseUrl?: string) {
  const speech = localSpeech(baseUrl);
  const spoken = await speech.synthesize({ text: "Where is my order? It was due on Monday.", format: "wav" }); // (4)
  const heard = await speech.transcribe({ audio: spoken.audio, mimeType: "audio/wav", filename: "question.wav" });
  console.log(`synthesized: ${spoken.audio.byteLength} bytes of ${spoken.contentType}`);
  console.log(`transcribed: ${heard.text.trim()}`);
  return { spoken, heard };
}

if (process.argv[1] === import.meta.filename) await main();
