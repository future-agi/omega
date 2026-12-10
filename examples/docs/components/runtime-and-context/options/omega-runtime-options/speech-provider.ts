// speechProvider: audio in the user's message is transcribed before the model call, so a text-only
// model can take voice input. The transcript replaces the audio part.
import { createOmegaOpenAISpeechProvider, runAgent } from "@omega/core";

export async function main(voiceNote: Uint8Array = new Uint8Array([82, 73, 70, 70])) {
  const speech = createOmegaOpenAISpeechProvider({ // (1)
    baseUrl: "https://api.openai.com/v1",
    apiKey: process.env.OPENAI_API_KEY ?? ""
  });
  const result = await runAgent(
    { name: "Voice desk", instructions: "Answer the caller.", model: "openai:gpt-4o-mini" },
    [
      {
        type: "audio",
        mimeType: "audio/wav",
        data: Buffer.from(voiceNote).toString("base64") // (2)
      }
    ],
    { speechProvider: speech }
  );
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
