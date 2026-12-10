// OmegaStreamingTranscriptionSessionInput: speech, audio or audioStream, transcribe and signal. The
// session consumes one streaming transcription and keeps a snapshot you can read at any time.
import {
  createOmegaBufferedStreamingSpeechProvider,
  createOmegaOpenAISpeechProvider,
  createOmegaStreamingTranscriptionSession
} from "@omega/core";

export async function main(chunks: AsyncIterable<Uint8Array>) {
  const hangUp = new AbortController();
  const session = createOmegaStreamingTranscriptionSession({
    speech: createOmegaBufferedStreamingSpeechProvider( // (1)
      createOmegaOpenAISpeechProvider({ baseUrl: "https://api.openai.com/v1" })
    ),
    audioStream: chunks, // (2)
    transcribe: { language: "en" }, // (3)
    signal: hangUp.signal // (4)
  });
  const snapshots = [];
  try {
    for await (const event of session.events()) {
      snapshots.push(session.snapshot());
      const heard = event.kind === "speech.transcription.delta" ? event.textDelta : "";
      if (heard === "goodbye") hangUp.abort();
    }
  } catch {
    // (5)
  }
  return { snapshots, final: session.snapshot() };
}
