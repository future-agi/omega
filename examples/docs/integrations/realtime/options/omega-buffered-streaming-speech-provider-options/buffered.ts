// OmegaBufferedStreamingSpeechProviderOptions: id, separator and skipEmpty.
import {
  createOmegaBufferedStreamingSpeechProvider,
  createOmegaOpenAISpeechProvider
} from "@omega/core";

export async function main(chunks: readonly Uint8Array[]) {
  const speech = createOmegaBufferedStreamingSpeechProvider(
    createOmegaOpenAISpeechProvider({ baseUrl: "https://api.openai.com/v1" }),
    {
      id: "chunked-openai", // (1)
      separator: " / ", // (2)
      skipEmpty: true // (3)
    }
  );
  async function* audioStream() { for (const chunk of chunks) yield chunk; }
  const transcripts: string[] = [];
  for await (const event of speech.transcribeStream!({ audioStream: audioStream() })) {
    if (event.kind === "speech.transcription.delta") transcripts.push(event.transcript ?? "");
    else transcripts.push(`final: ${event.result.text}`);
  }
  return { id: speech.id, transcripts };
}
