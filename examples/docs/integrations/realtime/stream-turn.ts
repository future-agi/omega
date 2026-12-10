// A streamed voice turn: audio arrives in chunks, and every stage reports as it goes, including the
// model's text while it is still writing.
import {
  createOmegaBufferedStreamingSpeechProvider,
  createOmegaOpenAISpeechProvider,
  runAgent,
  streamOmegaVoiceTurn
} from "@omega/core";

export async function main(chunks: AsyncIterable<Uint8Array>) {
  const speech = createOmegaBufferedStreamingSpeechProvider( // (1)
    createOmegaOpenAISpeechProvider({
      baseUrl: "https://api.openai.com/v1",
      apiKey: process.env.OPENAI_API_KEY ?? ""
    })
  );
  const kinds: string[] = [];
  let heard = "";
  let said = "";
  for await (const event of streamOmegaVoiceTurn({
    speech,
    audioStream: chunks, // (2)
    run: async (transcript, { onModelStreamEvent }) => { // (3)
      const result = await runAgent(
        { name: "Branch desk", instructions: "Answer briefly.", model: "openai:gpt-4o-mini" },
        transcript,
        onModelStreamEvent !== undefined ? { run: { onModelStreamEvent } } : {}
      );
      return String(result.content);
    }
  })) {
    kinds.push(event.kind);
    if (event.kind === "voice.transcription.delta") heard = event.transcript ?? heard;
    if (event.kind === "voice.response.delta") said += event.textDelta; // (4)
  }
  return { kinds, heard, said };
}
