// Deterministic T0 fixtures only. Every HTTP response is injected; no socket or credential is used.
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { createSpendBudgetLedger, type OmegaSpendLedgerEvent } from "./spend-budget.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

export const MODEL = "t0:fixture";
export const PRICE = { [MODEL]: { inputPerMillionUsd: 1, outputPerMillionUsd: 2, cacheReadPerMillionUsd: 0.25 } };
export const AGENT: AgentSpec = {
  id: "t0-answer", name: "T0 answer", instructions: "Execute the requested tool, then answer.",
  model: MODEL, tools: ["effect"], sandbox: { mode: "none" }
};
export const REQUEST: ModelRequest = {
  agent: AGENT, messages: [{ role: "user", content: "fixture request" }], tools: [], modalities: ["text"]
};
export const USAGE = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
export const WIRE_USAGE = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
export function physical(generate: ModelProvider["generate"]): ModelProvider {
  return { id: MODEL, supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 10 }, generate };
}
export function ledger(id = "t0-ledger") {
  const events: OmegaSpendLedgerEvent[] = [];
  const value = createSpendBudgetLedger({ id, policy: { maxRunTokens: 100_000, maxRunUsd: 1,
    reserveOutputTokens: 20, priceTable: PRICE } });
  value.subscribe((event) => { events.push(event); });
  return { value, events };
}
export function wire(responses: Array<() => Response | Promise<Response>>) {
  const bodies: Record<string, unknown>[] = [];
  const provider = new ChatCompletionsCompatibleProvider({ id: MODEL, model: "fixture", baseUrl: "https://example.invalid/v1",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const response = responses[bodies.length - 1];
      if (!response) throw new Error("T0 fixture exhausted: unexpected physical dispatch");
      return response();
    }
  });
  return { provider, bodies };
}
export function reply(content = "done", finishReason = "stop", extra: Record<string, unknown> = {}) {
  return { choices: [{ index: 0, finish_reason: finishReason, message: { role: "assistant", content, ...extra } }], usage: WIRE_USAGE };
}
export function toolReply(args = '{"value":"ok"}', name = "effect", id = "effect-1") {
  return reply("", "tool_calls", { tool_calls: [{ id, type: "function", function: { name, arguments: args } }] });
}
export function sse(chunks: unknown[], done = true): Response {
  const data = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
  return new Response(data, { headers: { "content-type": "text/event-stream" } });
}
export function toolStream(done = true): Response {
  return sse([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "effect-1", type: "function", function: { name: "effect", arguments: '{"value":' } }] } }] },
    ...(done ? [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"ok"}' } }] }, finish_reason: "tool_calls" }], usage: WIRE_USAGE }] : [])
  ], done);
}
export function answerStream(content = "done"): Response {
  return sse([{ choices: [{ index: 0, delta: { content }, finish_reason: "stop" }], usage: WIRE_USAGE }]);
}
export const completed = (): ModelResponse => ({ content: "done", usage: USAGE });
