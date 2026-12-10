// One voice turn on Google Cloud: Speech-to-Text, an agent, Text-to-Speech. One service-account key
// covers the whole turn; the provider reads no environment variable itself.
import { readFileSync } from "node:fs";
import {
  createOmegaBufferedStreamingSpeechProvider,
  createOmegaGoogleSpeechProvider,
  runOmegaVoiceTurn
} from "@omega/core";

export async function main(audio: Uint8Array) {
  const serviceAccount = JSON.parse(readFileSync(process.env.OMEGA_VERTEX_CREDS!, "utf8")); // (1)
  const project = process.env.GOOGLE_CLOUD_PROJECT ?? serviceAccount.project_id;
  const google = createOmegaGoogleSpeechProvider({
    serviceAccount,
    project,
    voice: "en-US-Chirp3-HD-Charon",
    languageCode: "en-US"
  });
  const speech = createOmegaBufferedStreamingSpeechProvider(google, { utterance: { pcm: { sampleRate: 16000 } } }); // (2)
  const turn = await runOmegaVoiceTurn({
    speech,
    audio,
    transcribe: { mimeType: "audio/wav" },
    run: async (transcript) => `You asked: ${transcript}`,
    synthesize: { format: "mp3" }
  });
  console.log(`heard: ${turn.transcript}`);
  console.log(`said: ${turn.responseText} (${turn.responseAudio.byteLength} bytes of ${turn.audioContentType})`);
  return turn;
}

if (process.argv[1] === import.meta.filename) await main(readFileSync(process.argv[2] ?? "question.wav"));
