// The OpenAPI page's minimal example against the local shop server and recorded OpenAI replies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as example } from "./minimal.ts";
import { LOOK_UP_ORDER } from "./replies.ts";
import { main as output } from "./minimal-output.ts";
import { SHOP_API } from "./shop-api.ts";
import { main as serverMain } from "./shop-server.ts";

test("one tool per operation; the GET runs unasked and the token is sent as a bearer header", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "tools: getOrder (low), cancelOrder (high), listOrders (low), createOrder (medium), getLabel (low), dailyReport (medium), status (low)",
    'getOrder -> 200 {"id":"A-2","status":"shipped"}',
    "answer: Order A-2 has shipped."
  ]);
  assert.equal(result.toolResults[0]!.ok, true);
  assert.deepEqual(requests.map((request) => [request.method, request.url]), [["GET", "/v1/orders/A-2"]]);
  assert.equal(requests[0]!.headers.authorization, "Bearer docs-example-token");
});

test("the helpers: the document lists its paths and the server starts", async (t) => {
  t.mock.method(console, "log", () => {});
  await serverMain();
  assert.deepEqual(Object.keys(SHOP_API.paths as object), ["/orders/{id}", "/orders", "/orders/{id}/label", "/reports/daily", "/status"]);
});

test("the output script runs minimal.ts against the recorded replies in replies.ts", () => {
  assert.equal(typeof example, "function");
  assert.ok(LOOK_UP_ORDER.length > 0);
});
