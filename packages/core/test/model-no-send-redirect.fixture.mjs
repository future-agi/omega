// Run in a fresh process: Node's own fetch follows a 307 from an accepting first hop to a closed origin.
import { createRetryingModelProvider } from "../src/model-retry.ts";
import { ChatCompletionsCompatibleProvider } from "../src/models.ts";

let calls = 0;
const waits = [];
const provider = new ChatCompletionsCompatibleProvider({
  id: "fixture", model: "fixture", baseUrl: process.argv[2],
  fetch: globalThis.fetch,
  token: async () => { calls++; return "fixture"; }
});
const wrapped = createRetryingModelProvider(provider, {
  totalRetryBudgetMs: 500, sleep: async (ms) => { waits.push(ms); }
});
try {
  await wrapped.generate({ messages: [], tools: [] });
  console.log(JSON.stringify({ outcome: "resolved", calls, waits }));
} catch (error) {
  console.log(JSON.stringify({ outcome: "rejected", code: error.cause?.code, calls, waits }));
}
