// The output block under the tool-media example: runs tool-media.ts against two recorded OpenAI
// replies (no key, no network): a view_chart call, then the answer. Prints what the example prints,
// what the tool returned, and what the tool result sent to the model held.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./tool-media.ts";

export async function main(): Promise<void> {
  const { result, requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_01", name: "view_chart", arguments: {} }] }),
      replyExchange(MODELS.openai, { id: "02", text: "Yes, up 12%." })
    ]
  }, () => example());
  const toolResult = result.toolResults[0]!;
  console.log(`tool returned: ${JSON.stringify(toolResult.content)}, media: ${toolResult.media?.length ?? 0} image`);
  const output = (requests[1]!.body.input as { type?: string; output?: { type: string; text?: string; image_url?: string }[] }[])
    .find((item) => item.type === "function_call_output")!.output!;
  for (const part of output) {
    console.log(`sent to the model: ${part.type} ${part.text ?? `${part.image_url!.slice(0, 32)}...`}`);
  }
}

if (process.argv[1] === import.meta.filename) await main();
