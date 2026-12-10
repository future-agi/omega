// Recorded replies for router-trace.ts: OpenAI answers 503 to the first two support questions, and
// Anthropic answers those; OpenAI answers the other two and the billing question.
import { type ReplayExchange, replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";

const openaiDown = (): ReplayExchange => ({
  request: { method: "POST", url: vendorEndpoint("openai:gpt-4o-mini").url },
  response: { status: 503, json: { error: { message: "The server is overloaded.", type: "server_error" } } }
});
const answer = (vendor: string, id: string): ReplayExchange => replyExchange(vendor, { id, text: "Yes, from 9 to 6." });

export const ROUTER_REPLIES: readonly ReplayExchange[] = [
  openaiDown(), answer("anthropic:claude-sonnet-4-6", "s1"),
  openaiDown(), answer("anthropic:claude-sonnet-4-6", "s2"),
  answer("openai:gpt-4o-mini", "s3"),
  answer("openai:gpt-4o-mini", "s4"),
  answer("openai:gpt-4o-mini", "b1")
];

/** Run `run` with the router's replies served `times` times over (one batch per routerTrace call). */
export async function withRouterReplies<T>(run: () => Promise<T>, times = 1) {
  const exchanges = Array.from({ length: times }, () => ROUTER_REPLIES).flat();
  return withReplay({ exchanges }, run);
}
