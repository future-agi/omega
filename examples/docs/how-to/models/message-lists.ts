// Message lists: tidy a conversation, build the two vendor request bodies from it, and count its tokens.
// The stand-in client records each body instead of sending it.
import {
  countTokensApproximately,
  filterMessages,
  mergeMessageRuns,
  toAnthropicMessages,
  toOpenAIMessages,
  type Message
} from "@omega/core";

export const conversation: Message[] = [
  { role: "system", content: "Answer in one sentence." },
  { role: "user", content: "Hello." },
  { role: "user", content: "Can you check order 17?" },
  { role: "assistant", content: "Checking.", toolCalls: [{ id: "call_1", name: "lookup_order", arguments: { id: 17 } }] },
  { role: "tool", toolCallId: "call_1", content: "shipped" },
  { role: "assistant", content: "Order 17 shipped." }
];

/** What a request would carry: the vendor and its JSON body. */
export interface RecordedRequest {
  readonly vendor: "openai" | "anthropic";
  readonly body: unknown;
}

/** The stand-in client: it keeps each request and sends nothing. */
export function recorder(): { requests: RecordedRequest[]; post(vendor: RecordedRequest["vendor"], body: unknown): void } {
  const requests: RecordedRequest[] = [];
  return { requests, post: (vendor, body) => { requests.push({ vendor, body }); } };
}

export function tidy(messages: readonly Message[]): Message[] {
  const withoutTools = filterMessages(messages, { excludeToolCalls: true }); // (1)
  return mergeMessageRuns(withoutTools); // (2)
}

export function main(client = recorder()) {
  const messages = tidy(conversation);
  client.post("openai", { model: "gpt-4o-mini", messages: toOpenAIMessages(messages) }); // (1)
  const { system, messages: turns } = toAnthropicMessages(messages);
  client.post("anthropic", { model: "claude-sonnet-4-6", max_tokens: 256, system, messages: turns }); // (2)
  console.log(`kept ${messages.length} of ${conversation.length} messages, about ${countTokensApproximately(messages)} tokens`); // (3)
  for (const request of client.requests) {
    const body = request.body as { messages: Array<{ role: string }> };
    console.log(`${request.vendor}: ${body.messages.map((message) => message.role).join(", ")}`);
  }
  return client;
}

if (process.argv[1] === import.meta.filename) main();
