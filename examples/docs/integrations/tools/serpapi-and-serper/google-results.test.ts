// Serper and SerpApi through createDefaultWebSearchTool: each key alone selects its provider, the
// request has the vendor's shape, the answer box comes first and is not repeated.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./google-results.ts";

test("each key selects its provider and the request has that vendor's shape", { timeout: 60_000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines, [
    "SERPER_API_KEY -> serper-search",
    '  POST https://google.serper.dev/search {"q":"node test runner","num":3}',
    "  2 results; first: Node.js test runner (https://nodejs.org/api/test.html)",
    "SERPAPI_API_KEY -> serpapi-search",
    "  GET https://serpapi.com/search.json?engine=google&q=node+test+runner&num=3&api_key=<key>",
    "  2 results; first: Node.js test runner (https://nodejs.org/api/test.html)"
  ]);
});
