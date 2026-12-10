// The output block under "A slow or failing handler": runs safe-handler.ts against a recorded OpenAI
// reply (no key) with a renderer that throws on every text delta. The example reports each failure on
// stderr; this script shows those lines on stdout, then the run's answer.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./safe-handler.ts";

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  const error = console.error;
  console.error = (message: unknown) => { lines.push(`stderr: ${String(message)}`); };
  try {
    const { result } = await withReplay(
      { exchanges: [replyExchange(MODELS.openai, { text: "Lisbon is the capital of Portugal." })] },
      () => example((event) => { if (event.kind === "model.stream.delta") throw new Error("screen gone"); })
    );
    lines.push(`answer: ${String(result.content)}`);
  } finally {
    console.error = error;
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
