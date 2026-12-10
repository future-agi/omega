// Recorded OpenAI replies for the agents page's examples, in OpenAI's own wire format (the
// Responses API). The replay serves them to the real OpenAI provider code, so the provider, the
// runtime and the tools all run for real; only the model's words are recorded. Tests and output
// scripts import these.
import {
  type RecordedRequest,
  type ReplayExchange,
  type ReplayExpectation,
  replyExchange,
  type ToolCallReply
} from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

/** The smallest example: the model calls lookup_order once, then answers from its result. */
export const SMALLEST_REPLIES: readonly ReplayExchange[] = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }]
  }),
  replyExchange(MODEL, { id: "02", text: "Order A-1042 has shipped and should arrive on 2 October." })
];

/** One plain answer, for a turn where the model calls no tool. */
export function answer(text: string, id = "01", expect?: ReplayExpectation): ReplayExchange {
  return replyExchange(MODEL, { id, text }, expect);
}

/** One turn in which the model asks for tool calls. */
export function callTools(calls: readonly ToolCallReply[], id = "01"): ReplayExchange {
  return replyExchange(MODEL, { id, toolCalls: calls });
}

/** The lines a page shows for what the model received on one request. */
export function describeRequest(request: RecordedRequest): string[] {
  const view = request.view;
  const tools = Array.isArray(request.body.tools) ? (request.body.tools as Record<string, unknown>[]) : [];
  const toolLines = tools.map((tool) => {
    return `tool ${String(tool.name)}: ${String(tool.description)} ${JSON.stringify(tool.parameters)}`;
  });
  return [
    `system: ${view.system}`,
    ...(toolLines.length === 0 ? ["tools: (none)"] : toolLines),
    ...view.messages.map((message) => `${message.role}: ${message.text}`),
    ...view.toolResults.map((result) => `tool result ${result.callId}: ${result.output}`)
  ];
}

/** Every request of a run, numbered, separated by a blank line. */
export function describeRequests(requests: readonly RecordedRequest[]): string[] {
  return requests.flatMap((request, index) => [
    ...(index > 0 ? [""] : []),
    `request ${index + 1}: ${request.view.model}`,
    ...describeRequest(request)
  ]);
}
