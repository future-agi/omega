// The output block under "Carry the conversation with history": runs stored-history.ts against three
// recorded OpenAI replies (no key, no network) and prints both answers and the stored transcript.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./stored-history.ts";

export const RECORDED = [
  replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_01", name: "look_up_flight", arguments: { flight: "TP123" } }] }),
  replyExchange(MODELS.openai, { id: "02", text: "TP123 leaves at 07:40." }),
  replyExchange(MODELS.openai, { id: "03", text: "You asked about TP123." }, { toolResultIncludes: ["07:40"] })
];

export async function main(): Promise<string[]> {
  const { result } = await withReplay({ exchanges: RECORDED }, example);
  const roles = result.stored.map((message) => (message.toolCalls?.length ? `${message.role}(${message.toolCalls[0]!.name})` : message.role));
  return [
    `first  (${result.first.sessionId}): ${String(result.first.content)}`,
    `second (${result.second.sessionId}): ${String(result.second.content)}`,
    `stored: ${roles.join(", ")}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
