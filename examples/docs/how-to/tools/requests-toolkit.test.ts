// How-to "Call an HTTP endpoint": the tools are limited to one origin, the header goes to that origin
// only, reads run unasked and the write waits for the handler. The check prints the lines the page shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHECK_KEY, main as check } from "./requests-toolkit-check.ts";
import { ordersTools } from "./requests-toolkit.ts";

test("check that it works: lookup unasked, refund asked about, key sent to the allowed origin only", async (t) => {
  process.env.ORDERS_API_KEY = CHECK_KEY;
  const log = t.mock.method(console, "log", () => {});
  try {
    const { result, received } = await check();
    assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
      "tools: http_get (never), http_post (always), http_put (always), http_patch (always), http_delete (always)",
      'approval asked: http_post {"url":"https://orders.example.com/v1/orders/A-2/refunds","body":{"amountCents":2599}}',
      'http_get -> 200 {"id":"A-2","status":"delivered","totalCents":2599}',
      'http_post -> 201 {"refundId":"rf_1","amountCents":2599}',
      "answer: Refunded $25.99 on order A-2 (rf_1).",
      "the API received: GET /v1/orders/A-2 (key sent); POST /v1/orders/A-2/refunds (key sent)"
    ]);
    assert.deepEqual(result.toolResults.map((c) => c.ok), [true, true]);
    assert.equal(received.every((r) => r.key === CHECK_KEY), true);
  } finally {
    delete process.env.ORDERS_API_KEY;
  }
});

test("a URL outside the allowed origin fails before any request", async () => {
  let requests = 0;
  const tools = ordersTools({ fetch: async () => (requests += 1, Response.json({})), resolve: async () => [{ address: "93.184.216.34", family: 4 }] });
  const get = tools.find((tool) => tool.name === "http_get")!;
  await assert.rejects(
    async () => get.execute({ url: "https://elsewhere.example.com/v1/orders/A-2" }, {} as never),
    /RequestsToolError \(domain_not_allowed\): GET to https:\/\/elsewhere\.example\.com/
  );
  assert.equal(requests, 0);
});
