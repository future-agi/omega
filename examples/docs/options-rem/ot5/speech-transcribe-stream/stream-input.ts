// OmegaSpeechTranscribeStreamInput: what a provider's transcribeStream takes. Here the buffered
// wrapper sends each chunk of a call to an OpenAI-compatible transcription endpoint.
import {
  createOmegaBufferedStreamingSpeechProvider,
  createOmegaOpenAISpeechProvider
} from "@omega/core";

export async function main(call: AsyncIterable<Uint8Array>, hangUp: AbortSignal) {
  const speech = createOmegaBufferedStreamingSpeechProvider(
    createOmegaOpenAISpeechProvider({ baseUrl: "https://api.openai.com/v1" })
  );
  const heard: string[] = [];
  for await (const event of speech.transcribeStream!({
    audioStream: call, // (1)
    filename: "call.wav", // (2)
    mimeType: "audio/wav",
    model: "whisper-1", // (3)
    language: "en",
    prompt: "Names: Ana Ruiz, Omega", // (4)
    signal: hangUp // (5)
  })) {
    const delta = event.kind === "speech.transcription.delta";
    heard.push(delta ? event.textDelta : `= ${event.result.text}`);
  }
  return heard;
}
