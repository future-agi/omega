// A WebSearchPort you write becomes the standard web_search tool: its id is the result's backend,
// the model's count reaches search(), and deadlineMs turns a search that never answers into a
// failed tool result the model reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED, main as noKey } from "./custom-port-no-key.ts";
import { main } from "./custom-port.ts";

test("a custom port answers as web_search, and deadlineMs bounds a stalled one", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.deepEqual(result.answered.toolResults[0]!.content, {
    ok: true,
    backend: "handbook-search",
    query: "submit receipts",
    resultCount: 1,
    results: [{ title: "Expenses", url: "https://handbook.example.com/expenses", snippet: "Submit receipts within 30 days." }]
  });
  assert.deepEqual(result.timedOut.toolResults[0]!.content, {
    ok: false,
    error: "web_search failed: web_search timed out after 200ms"
  });
  assert.equal(result.timedOut.toolResults[0]!.ok, true, "the tool returned a result; it did not throw");
  assert.match(requests[3]!.view.toolResults[0]!.output, /timed out after 200ms/);
});

test("the no-key runner prints both tool results", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  const printed = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(printed.length, 2);
  assert.match(printed[0]!, /^web_search -> {"ok":true,"backend":"handbook-search"/);
  assert.equal(printed[1], 'web_search -> {"ok":false,"error":"web_search failed: web_search timed out after 200ms"}');
});
