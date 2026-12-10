// The output block under "Smallest working example": runs image-input.ts against a recorded OpenAI
// reply and prints the answer, then the user message as the provider sent it.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./image-input.ts";

export const ANSWER = "The total is 42.50 EUR.";

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {};
  try {
    const { result, requests } = await withReplay(
      { exchanges: [replyExchange(MODELS.openai, { text: ANSWER })] },
      () => example(MODELS.openai)
    );
    const input = requests[0]!.body.input as { role: string; content: unknown }[];
    return [
      `answer: ${result.content}`,
      `input sent to ${requests[0]!.url}:`,
      ...JSON.stringify(input, null, 2).split("\n")
    ];
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
