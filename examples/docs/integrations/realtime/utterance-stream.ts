// A microphone stream of 20 ms PCM frames, transcribed once per utterance: the buffered provider
// cuts the stream at each pause and sends each utterance as one WAV file.
import { createOmegaBufferedStreamingSpeechProvider, createOmegaOpenAISpeechProvider } from "@omega/core";

export async function main(microphone: AsyncIterable<Uint8Array>) {
  const speech = createOmegaBufferedStreamingSpeechProvider(
    createOmegaOpenAISpeechProvider({
      baseUrl: "https://api.openai.com/v1",
      apiKey: process.env.OPENAI_API_KEY ?? ""
    }),
    { utterance: { pcm: { sampleRate: 16_000 } } } // (1)
  );
  const utterances: string[] = [];
  for await (const event of speech.transcribeStream!({ audioStream: microphone, language: "en" })) {
    if (event.kind === "speech.transcription.delta") utterances.push(event.textDelta); // (2)
  }
  return utterances;
}
