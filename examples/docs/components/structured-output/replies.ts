// Recorded OpenAI replies for the structured-output page, in OpenAI's own wire format. The model's
// words are recorded; the provider, the contract, the parsing and the validation run for real.
import { type RecordedRequest, type ReplayExchange, replyExchange, type ToolCallReply } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

/** A reply with this exact text. */
export function reply(text: string, id = "01"): ReplayExchange {
  return replyExchange(MODEL, { id, text });
}

/** One turn in which the model asks for tool calls instead of answering. */
export function callTools(calls: readonly ToolCallReply[], id = "01"): ReplayExchange {
  return replyExchange(MODEL, { id, toolCalls: calls });
}

/** The smallest example's reply: JSON that matches the ticket schema. */
export const TICKET_JSON = '{"category":"billing","priority":2,"summary":"Charged twice for order A-1042."}';
export const TICKET_REPLIES: readonly ReplayExchange[] = [reply(TICKET_JSON)];

/** What the model was shown on each request: the system prompt, the native format and the messages. */
export function describeRequests(requests: readonly RecordedRequest[]): string[] {
  return requests.flatMap((request, index) => [
    ...(index > 0 ? [""] : []),
    `request ${index + 1}: ${request.view.model}`,
    `system: ${request.view.system}`,
    `tools: ${request.view.tools.length > 0 ? request.view.tools.join(", ") : "(none)"}`,
    `format: ${describeFormat(request.body)}`,
    ...request.view.messages.map((message) => `${message.role}: ${message.text}`)
  ]);
}

/** The Responses API `text.format` the request carries, in one line. */
function describeFormat(body: Readonly<Record<string, unknown>>): string {
  const format = (body.text as { format?: { type: string; name: string; strict: boolean; schema: unknown } } | undefined)?.format;
  if (format === undefined) return "(none)";
  return `${format.type} "${format.name}", strict: ${format.strict}, schema ${JSON.stringify(format.schema)}`;
}
