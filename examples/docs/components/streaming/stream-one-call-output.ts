// The output block under "Stream without an agent": stream-one-call.ts against a recorded OpenAI reply.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./stream-one-call.ts";

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  const reply = replyExchange(MODELS.openai, { text: "Lisbon is the capital of Portugal." });
  await withReplay({ exchanges: [reply] }, () => example((line) => lines.push(line)));
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
