// Run agent.ts with no API key and no network. The model's two replies are recorded in OpenAI's
// wire format and served to the real OpenAI provider code; Brave's answer is recorded in Brave's
// response format and served to the real Brave port. The model searches once, then answers.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./agent.ts";
import { withSearchBackends } from "./search-backends.ts";

export const QUERY = "Node.js built-in test runner release";
export const ANSWER =
  "Node.js 18 added the built-in test runner, node:test, and it is stable since Node.js 20 " +
  "(https://nodejs.org/api/test.html).";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(
    MODELS.openai,
    { id: "01", toolCalls: [{ id: "call_01", name: "web_search", arguments: { query: QUERY, count: 2 } }] },
    { tools: ["web_search"] }
  ),
  replyExchange(MODELS.openai, { id: "02", text: ANSWER }, { toolResultIncludes: ["https://nodejs.org/api/test.html"] })
];

/** The environment the page's example runs in: a Brave key is set. */
export const ENV = { BRAVE_API_KEY: "placeholder-key" };

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => withSearchBackends(() => example(ENV)));
}

if (process.argv[1] === import.meta.filename) await main();
