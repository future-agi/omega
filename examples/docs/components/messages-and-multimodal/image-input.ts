// Send an image with a question. The input is a list of content parts instead of a string: text,
// and an image given by URL (or as base64 `data` with its `mimeType`).
import { runAgent } from "@omega/core";

export async function main(model = "openai:gpt-4o-mini") {
  const result = await runAgent(
    { name: "Receipt reader", instructions: "Answer from the image only.", model },
    [
      { type: "text", text: "What is the total on this receipt?" }, // (1)
      { type: "image", url: "https://example.com/receipt.png", imageDetail: "high" } // (2)
    ]
  );
  console.log(result.content);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
