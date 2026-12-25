// The output block under "Model parameters": runs model-parameters.ts against two recorded replies,
// Anthropic then Gemini (no key, no network), and prints which parameter each request carried.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./model-parameters.ts";

export async function main(): Promise<string[]> {
  const { result, requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.anthropic, { text: "Crumb & Co." }),
      replyExchange(MODELS.google, { text: "Rise Up." })
    ]
  }, example);
  const shown = (body: Readonly<Record<string, unknown>>) =>
    JSON.stringify({ temperature: body.temperature, reasoning_effort: body.reasoning_effort });
  return [
    `anthropic: ${shown(requests[0]!.body)} -> ${String(result.withTemperature.content)}`,
    `gemini: ${shown(requests[1]!.body)} -> ${String(result.withEffort.content)}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
