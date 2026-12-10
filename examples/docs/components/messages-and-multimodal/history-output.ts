// The output block under the history example: runs history.ts on two wires against recorded replies
// (no key, no network): OpenAI's Responses API, then Gemini's Chat Completions route. Prints what
// the example prints, then the messages each request carried, in order.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./history.ts";

export const ANSWER = "Pro exports over 1 GB run in the background; check your email for the file.";

export async function main(): Promise<void> {
  const openai = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: ANSWER })] }, () => example(MODELS.openai));
  const body = openai.requests[0]!.body;
  console.log(`openai instructions: ${JSON.stringify(body.instructions)}`);
  for (const message of body.input as { role: string; content: unknown }[]) {
    console.log(`openai input:        ${message.role}: ${typeof message.content === "string" ? message.content : JSON.stringify(message.content)}`);
  }
  const chat = await withReplay({ exchanges: [replyExchange(MODELS.google, { text: ANSWER })] }, () => example(MODELS.google));
  for (const message of chat.requests[0]!.body.messages as { role: string; content: string }[]) {
    console.log(`gemini messages:     ${message.role}: ${message.content}`);
  }
}

if (process.argv[1] === import.meta.filename) await main();
