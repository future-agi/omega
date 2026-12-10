// The output block under "Smallest working example": runs stream-text.ts against recorded OpenAI
// replies and prints what it writes, then the kinds of events the callback received per model call.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./stream-text.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";

export function recorded() {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "Lisbon" } }] }),
    replyExchange(MODELS.openai, { id: "02", text: ANSWER })
  ];
}

export async function main(): Promise<string> {
  let written = "";
  await withReplay({ exchanges: recorded() }, () => example((text) => { written += text; }));
  return written;
}

if (process.argv[1] === import.meta.filename) process.stdout.write(await main());
