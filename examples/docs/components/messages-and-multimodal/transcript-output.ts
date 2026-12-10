// The output block under "Read the transcript": runs transcript.ts against recorded OpenAI replies and
// prints the first run's messages, one line each.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { Message } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { type RecordedRequest, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./transcript.ts";

export function recorded() {
  return [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_01", name: "look_up_order", arguments: { orderId: "A-1001" } }]
    }),
    replyExchange(MODELS.openai, { id: "02", text: "Order A-1001 has shipped." }),
    replyExchange(MODELS.openai, { id: "03", text: "Yes: it has shipped, so it has left the warehouse." })
  ];
}

export function line(message: Message): string {
  const role = message.role.padEnd(10);
  if (message.toolCalls?.length) {
    const calls = message.toolCalls.map((c) => `${c.name} ${JSON.stringify(c.arguments)} (id ${c.id})`);
    return `${role} toolCalls: ${calls.join(", ")}`;
  }
  const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  if (message.role === "tool") return `${role} ${message.name}, toolCallId ${message.toolCallId}: ${text}`;
  return `${role} ${text}`;
}

export async function run(): Promise<{
  readonly lines: string[];
  readonly requests: readonly RecordedRequest[];
  readonly answer: string;
}> {
  const { result, requests } = await withReplay({ exchanges: recorded() }, () => example());
  return { lines: result.first.messages.map(line), requests, answer: String(result.second.content) };
}

if (process.argv[1] === import.meta.filename) {
  for (const text of (await run()).lines) console.log(text);
}
