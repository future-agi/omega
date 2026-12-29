// How-to "Call a REST API": one tool per kept operation, the key sent from the environment and never
// shown to the model, the read unasked and the write asked about. Also: the admin operation is high
// risk when kept, writes are asked about at the default threshold, and an HTTP error fails the call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiTools, runAgent } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { CHECK_KEY, fixture, main as check } from "./call-a-rest-api-check.ts";
import { ORDERS_API, ordersTools } from "./call-a-rest-api.ts";
import { startOrdersServer } from "./orders-server.ts";

test("check that it works: lookup unasked, refund asked about, key sent to the API only", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests, apiRequests } = await check();

  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "tools: orders_getOrder (low), orders_refundOrder (medium)",
    'approval asked: orders_refundOrder {"path":{"orderId":"A-2"},"body":{"amountCents":2599,"reason":"Arrived broken."}}',
    'orders_getOrder -> 200 {"id":"A-2","status":"delivered","totalCents":2599}',
    'orders_refundOrder -> 201 {"refundId":"rf_1","amountCents":2599}',
    "answer: Refunded $25.99 on order A-2 (rf_1).",
    "the API received: GET /v1/orders/A-2 (key sent); POST /v1/orders/A-2/refunds (key sent)"
  ]);
  assert.deepEqual(result.toolResults.map((c) => c.ok), [true, true]);
  assert.equal(apiRequests.every((r) => r.apiKey === CHECK_KEY), true);
  assert.equal(JSON.stringify(requests.map((r) => r.body)).includes(CHECK_KEY), false, "the model never saw the key");

  const offered = (requests[0]!.body.tools as { name: string; parameters: { properties: object } }[])[1]!;
  assert.equal(offered.name, "orders_refundOrder");
  assert.deepEqual(Object.keys(offered.parameters.properties), ["path", "body"], "arguments are grouped by location");
});

test("step 2: without includeOperation the admin DELETE is a tool too, at high risk", () => {
  const all = apiTools(ORDERS_API, { namePrefix: "orders_" });
  assert.deepEqual(all.map((t) => [t.name, t.annotations?.risk, t.annotations?.approval?.mode]), [
    ["orders_getOrder", "low", "never"],
    ["orders_refundOrder", "medium", "always"],
    ["orders_purgeOrder", "high", "always"]
  ]);
  assert.deepEqual(ordersTools().map((t) => t.name), ["orders_getOrder", "orders_refundOrder"]);
});

test("at the default approval threshold the POST is asked about too", async (t) => {
  t.mock.method(console, "log", () => {});
  const server = await startOrdersServer(CHECK_KEY);
  process.env.ORDERS_API_KEY = CHECK_KEY;
  const asked: string[] = [];
  try {
    await withReplay(fixture, () =>
      runAgent(
        { name: "Order desk", instructions: "Refund.", model: "openai:gpt-6-luna", tools: ordersTools(server.baseUrl) },
        "Order A-2 arrived broken. Refund it in full.",
        { approveTool: (request) => (asked.push(request.toolName), { approved: true }) }
      )
    );
    assert.deepEqual(asked, ["orders_refundOrder"], "the write was asked about");
    assert.equal(server.requests.at(-1)!.method, "POST", "the approved refund was sent");
  } finally {
    delete process.env.ORDERS_API_KEY;
    await server.close();
  }
});

test("an HTTP error fails the call, and its error carries the status and the body", async (t) => {
  t.mock.method(console, "log", () => {});
  const server = await startOrdersServer(CHECK_KEY);
  process.env.ORDERS_API_KEY = "wrong-key";
  try {
    const exchanges = [
      fixture.exchanges[0]!,
      replyExchange(MODELS.openai, { id: "02", text: "I could not reach the order system." }, { toolResultIncludes: ["HTTP 401"] })
    ];
    const { result } = await withReplay({ exchanges }, () =>
      runAgent({ name: "Order desk", instructions: "Look it up.", model: "openai:gpt-6-luna", tools: ordersTools(server.baseUrl) }, "Where is A-2?")
    );
    const [call] = result.toolResults;
    assert.equal(call!.ok, false);
    assert.match(call!.error ?? "", /^orders_getOrder: HTTP 401 from GET http:\/\/127\.0\.0\.1:\d+\/v1\/orders\/A-2/);
  } finally {
    delete process.env.ORDERS_API_KEY;
    await server.close();
  }
});

test("the key is read when a call is made, not when the tools are built", async (t) => {
  t.mock.method(console, "log", () => {});
  const server = await startOrdersServer(CHECK_KEY);
  delete process.env.ORDERS_API_KEY;
  const tools = ordersTools(server.baseUrl);
  process.env.ORDERS_API_KEY = CHECK_KEY;
  try {
    const exchanges = [
      fixture.exchanges[0]!,
      replyExchange(MODELS.openai, { id: "02", text: "A-2 is delivered." }, { toolResultIncludes: ['"status":200'] })
    ];
    await withReplay({ exchanges }, () =>
      runAgent({ name: "Order desk", instructions: "Look it up.", model: "openai:gpt-6-luna", tools }, "Where is A-2?")
    );
    assert.equal(server.requests[0]!.apiKey, CHECK_KEY);
  } finally {
    delete process.env.ORDERS_API_KEY;
    await server.close();
  }
});

test("with ORDERS_API_KEY unset the call fails before any request, naming the scheme", async (t) => {
  t.mock.method(console, "log", () => {});
  const server = await startOrdersServer(CHECK_KEY);
  delete process.env.ORDERS_API_KEY;
  try {
    const exchanges = [
      fixture.exchanges[0]!,
      replyExchange(MODELS.openai, { id: "02", text: "The order system is not configured." }, {
        toolResultIncludes: ["Missing OpenAPI credentials"]
      })
    ];
    const { result } = await withReplay({ exchanges }, () =>
      runAgent({ name: "Order desk", instructions: "Look it up.", model: "openai:gpt-6-luna", tools: ordersTools(server.baseUrl) }, "Where is A-2?")
    );
    assert.equal(result.toolResults[0]!.ok, false);
    assert.equal(result.toolResults[0]!.error, "Missing OpenAPI credentials for required auth scheme(s): ordersKey. Set the environment variable ORDERS_API_KEY for ordersKey.");
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});
