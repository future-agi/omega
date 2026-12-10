// Call a REST API, live: the page's OpenAPI tools on a real model, against the orders service on
// 127.0.0.1 over real HTTP. The model looks the order up, asks before the refund, and refunds the
// full 2599 cents; the key goes in the header the document names.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/tools/ht1/call-a-rest-api.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { ordersTools } from "./call-a-rest-api.ts";
import { startOrdersServer } from "./orders-server.ts";

const live = liveModel();

test("a real model reads, asks, then refunds through the API", { skip: live.skip }, async () => {
  process.env.ORDERS_API_KEY = "live-orders-key";
  const server = await startOrdersServer("live-orders-key");
  const asked: string[] = [];
  try {
    const result = await runAgent(
      { name: "Order desk", instructions: "Look the order up before you change it, then answer in one sentence.", model: live.id!, tools: ordersTools(server.baseUrl) },
      "Order A-2 arrived broken. Refund it in full.",
      { providers: [live.provider!], approveTool: (request) => { asked.push(request.toolName); return { approved: true, reviewerId: "support-lead" }; } }
    );
    liveLog(`model: ${live.label}`);
    liveLog(`approval asked: ${asked.join(", ")}`);
    for (const r of server.requests) liveLog(`${r.method} ${r.url} key=${r.apiKey === "live-orders-key" ? "sent" : "missing"} ${r.body}`);
    liveLog(`answer: ${liveText(result.content)}`);
    assert.deepEqual(server.requests.map((r) => `${r.method} ${r.url}`), ["GET /v1/orders/A-2", "POST /v1/orders/A-2/refunds"]);
    assert.equal(JSON.parse(server.requests[1]!.body).amountCents, 2599);
    assert.ok(asked.length >= 1 && asked.every((name) => name.startsWith("orders_")));
  } finally {
    await server.close();
  }
});
