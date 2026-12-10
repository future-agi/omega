// The wire script prints one line per vendor: its host, its wire format, the bare model name and the
// same tool, lookup_order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./portability-wire.ts";

test("each vendor gets its own wire format and the same tool", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  const expected = [
    "api.openai.com  responses  model=gpt-4o-mini  tools=lookup_order",
    "api.anthropic.com  anthropic-messages  model=claude-sonnet-4-6  tools=lookup_order,web_search,web_fetch",
    "api.groq.com  chat-completions  model=openai/gpt-oss-120b  tools=lookup_order"
  ];
  assert.deepEqual(lines, expected);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), expected);
});
