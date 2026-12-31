// Keyless test for cookbook 15. Run: node --test examples/cookbook/15-rest-api-agent-openapi/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import { runAgent } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { createModel, createShopTools, refundDesk, runShopAgent, startShopApi } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

let api;
before(async () => {
  api = await startShopApi();
});
after(() => api.close());
beforeEach(() => {
  api.requests.length = 0;
});

const env = () => ({ SHOP_API_KEY: api.apiKey });
const seen = () => api.requests.map((request) => `${request.method} ${request.url}`);
const byName = (result, name) => result.toolResults.find((item) => item.name === name);
const oneTurn = (toolCalls) => scriptedModel({ id: "scripted-one-turn", turns: [{ content: "", toolCalls }, "done"] });

test("the import makes one tool per operation, minus the admin one, annotated from the HTTP method", () => {
  const tools = createShopTools({ baseUrl: api.baseUrl, env: env() });
  assert.deepEqual(
    tools.map((item) => [
      item.name,
      item.annotations.risk,
      item.annotations.readOnly,
      item.annotations.destructive,
      item.annotations.approval.mode
    ]),
    [
      ["shop_listOrders", "low", true, false, "never"],
      ["shop_getOrder", "low", true, false, "never"],
      ["shop_cancelOrder", "high", false, true, "always"],
      ["shop_createRefund", "medium", false, true, "always"]
    ]
  );

  // Input is grouped by where each value goes in the HTTP request.
  const refund = tools.find((item) => item.name === "shop_createRefund");
  assert.deepEqual(refund.inputSchema, {
    type: "object",
    properties: {
      path: {
        type: "object",
        properties: { orderId: { type: "string" } },
        additionalProperties: false,
        required: ["orderId"]
      },
      body: {
        type: "object",
        properties: { amountCents: { type: "integer", minimum: 1 }, reason: { type: "string" } },
        required: ["amountCents", "reason"]
      }
    },
    additionalProperties: false,
    required: ["path", "body"]
  });
  assert.equal(refund.description, "Refund part or all of an order\n\nPOST /orders/{orderId}/refunds");
  assert.deepEqual(refund.annotations.provenance, {
    kind: "openapi",
    source: "Shop API",
    operationId: "createRefund",
    method: "POST",
    path: "/orders/{orderId}/refunds",
    version: "1.4.0"
  });
});

test("reads run, the refund is approved and sent, the cancel is refused and never sent", async () => {
  const model = createModel();
  const asked = [];
  const { result } = await runShopAgent({ baseUrl: api.baseUrl, env: env(), model, approveTool: refundDesk(asked) });

  assert.equal(model.calls, 3);
  assert.deepEqual(seen(), ["GET /v1/orders/1002", "POST /v1/orders/1002/refunds"]);
  assert.deepEqual(api.requests[1].body, { amountCents: 1999, reason: "Arrived damaged" });
  // Every request carried the key from `env`, as the X-API-Key header.
  assert.ok(api.requests.every((request) => request.apiKey === api.apiKey));

  // Only the two writes reached the approval handler, with the model's grouped arguments.
  assert.deepEqual(asked.map((request) => [request.toolName, request.risk]), [
    ["shop_createRefund", "medium"],
    ["shop_cancelOrder", "high"]
  ]);
  assert.deepEqual(asked[0].arguments, { path: { orderId: "1002" }, body: { amountCents: 1999, reason: "Arrived damaged" } });

  // A tool result is the HTTP response: status, ok, headers and parsed body.
  const refund = byName(result, "shop_createRefund");
  assert.equal(refund.ok, true);
  assert.equal(refund.content.status, 201);
  assert.equal(refund.content.ok, true);
  assert.deepEqual(refund.content.body, { refundId: "rf_1", orderId: "1002", amountCents: 1999 });
  const cancel = byName(result, "shop_cancelOrder");
  assert.equal(cancel.ok, false);
  assert.equal(cancel.error, "Cancellations and large refunds go through the billing team.");

  // The API key never reached the model: not in the tool schemas, not in any tool result.
  assert.equal(JSON.stringify(model.requests).includes(api.apiKey), false);
  assert.equal(
    result.content,
    "Refunded $19.99 on order 1002 (rf_1). Order 1003 was not cancelled: Cancellations and large refunds go through the billing team."
  );
});

test('at the default "high" threshold every imported write asks: with no handler, none is sent', async () => {
  const model = oneTurn([
    { id: "r", name: "shop_createRefund", arguments: { path: { orderId: "1002" }, body: { amountCents: 100, reason: "goodwill" } } },
    { id: "c", name: "shop_cancelOrder", arguments: { path: { orderId: "1003" } } }
  ]);
  const { result } = await runShopAgent({ baseUrl: api.baseUrl, env: env(), model, approveTool: null, approvalRiskThreshold: "high" });
  assert.deepEqual(seen(), []);
  assert.equal(byName(result, "shop_createRefund").error, "Tool approval is required, but no approval handler is configured.");
  assert.equal(byName(result, "shop_cancelOrder").error, "Tool approval is required, but no approval handler is configured.");
});

test("classifyOperation can let one trusted write run unasked", async () => {
  const classifyOperation = (operation) => (operation.operationId === "createRefund" ? { approval: { mode: "never" } } : undefined);
  const refund = createShopTools({ baseUrl: api.baseUrl, env: env(), classifyOperation }).find((item) => item.name === "shop_createRefund");
  assert.deepEqual([refund.annotations.risk, refund.annotations.approval.mode], ["medium", "never"]);

  const model = oneTurn([
    { id: "r", name: "shop_createRefund", arguments: { path: { orderId: "1002" }, body: { amountCents: 100, reason: "goodwill" } } }
  ]);
  const { result } = await runShopAgent({ baseUrl: api.baseUrl, env: env(), model, approveTool: null, approvalRiskThreshold: "high", classifyOperation });
  assert.equal(result.toolResults[0].content.status, 201);
  assert.deepEqual(seen(), ["POST /v1/orders/1002/refunds"]);
});

test("an HTTP error fails the tool call: its error names the status and the body for the model to read", async () => {
  const model = oneTurn([{ id: "g", name: "shop_getOrder", arguments: { path: { orderId: "9999" } } }]);
  const { result } = await runShopAgent({ baseUrl: api.baseUrl, env: env(), model });
  const [lookup] = result.toolResults;
  assert.equal(lookup.ok, false);
  assert.match(lookup.error, /^shop_getOrder: HTTP 404 from GET http:\/\/127\.0\.0\.1:\d+\/v1\/orders\/9999: \{"error":"order 9999 not found"\}$/);
  const shown = model.requests[1].messages.find((message) => message.role === "tool").content;
  assert.match(String(shown), /HTTP 404/);
});

test("query parameters go in `query`, and an undeclared one is refused before any request", async () => {
  const model = oneTurn([
    { id: "ok", name: "shop_listOrders", arguments: { query: { status: "open", limit: 5 } } },
    { id: "bad", name: "shop_listOrders", arguments: { query: { status: "open", apiKey: "guess" } } }
  ]);
  const { result } = await runShopAgent({ baseUrl: api.baseUrl, env: env(), model });
  assert.deepEqual(seen(), ["GET /v1/orders?status=open&limit=5"]);
  assert.equal(result.toolResults[0].content.status, 200);
  assert.match(result.toolResults[1].error, /^Invalid input for shop_listOrders: input\.query\.apiKey is not an allowed property\./);
});

test("with no credential in the environment the call fails before it reaches the API", async () => {
  const model = oneTurn([{ id: "g", name: "shop_getOrder", arguments: { path: { orderId: "1002" } } }]);
  const { result } = await runShopAgent({ baseUrl: api.baseUrl, env: {}, model });
  assert.equal(result.toolResults[0].ok, false);
  assert.equal(result.toolResults[0].error, "Missing OpenAPI credentials for required auth scheme(s): shopKey. Set the environment variable SHOP_API_KEY for shopKey.");
  assert.deepEqual(seen(), []);
});

test("a per-run key can ride on run metadata: the tool sends it, and the model request's metadata leaves it out", async () => {
  // A per-tenant key, say. Top level and under `omega` both work; the runtime strips both copies from
  // what the model provider receives, and keeps the rest of the metadata.
  for (const metadata of [
    { tenant: "acme", openApiCredentials: { shopKey: { value: api.apiKey } } },
    { tenant: "acme", omega: { lane: "support", openApiCredentials: { shopKey: { value: api.apiKey } } } }
  ]) {
    api.requests.length = 0;
    const model = oneTurn([{ id: "g", name: "shop_getOrder", arguments: { path: { orderId: "1002" } } }]);
    const result = await runAgent(
      { name: "Shop support", instructions: "Look orders up.", model: model.id, tools: createShopTools({ baseUrl: api.baseUrl, env: {} }) },
      "Where is order 1002?",
      { providers: [model], run: { metadata } }
    );
    assert.equal(result.toolResults[0].content.status, 200);
    assert.deepEqual(api.requests.map((request) => [request.method, request.url, request.apiKey]), [["GET", "/v1/orders/1002", api.apiKey]]);
    const { openApiCredentials, ...rest } = metadata;
    const expected = rest.omega === undefined ? rest : { ...rest, omega: { lane: "support" } };
    assert.deepEqual(model.requests.map((request) => request.metadata), [expected, expected]);
    assert.equal(JSON.stringify(model.requests).includes(api.apiKey), false);
  }
});

test("node examples/cookbook/15-rest-api-agent-openapi/index.mjs prints the answer and what the API saw", () => {
  const childEnv = { ...process.env };
  delete childEnv.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env: childEnv, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^answer: Refunded \$19\.99 on order 1002 \(rf_1\)\. Order 1003 was not cancelled: /m);
  assert.match(run.stdout, /^tool shop_createRefund ok=true -> HTTP 201 \{"refundId":"rf_1","orderId":"1002","amountCents":1999\}$/m);
  assert.match(run.stdout, /^tool shop_cancelOrder ok=false -> Cancellations and large refunds go through the billing team\.$/m);
  assert.match(run.stdout, /^api saw: GET \/v1\/orders\/1002; POST \/v1\/orders\/1002\/refunds$/m);
});
