/**
 * Cookbook 15: a REST API agent built from an OpenAPI document.
 *
 * `apiTools` turns every operation in an OpenAPI 3 document into a tool: a name, a description, an
 * input schema grouped as { path, query, header, body }, annotations derived from the HTTP method,
 * and an `execute` that makes the HTTP request. The API key is bound from the environment and sent
 * as a header; the configured key is bound to the HTTP header. Reads run freely, and every write goes to an approval
 * handler first. An admin operation is left out of the import entirely.
 *
 * Keyless by default: the API is a local stand-in on 127.0.0.1 (random port) and a scripted model
 * plays the LLM. With OMEGA_LIVE_VERTEX=1 Gemini drives the same local API through Vertex AI,
 * capped at three model calls: a tool turn, an answer turn and one answer retry.
 *
 *     node examples/cookbook/15-rest-api-agent-openapi/index.mjs
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { apiTools, InMemoryTraceSink, runAgent } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted, toolOutputs } from "@omega/core/testing";

// 1. The OpenAPI document, as you would get it from the API's owner.
export const SHOP_OPENAPI = JSON.parse(readFileSync(new URL("./shop-openapi.json", import.meta.url), "utf8"));

// 2. Import it. `baseUrl` overrides the document's server; `credentials` binds the `shopKey`
//    security scheme to an environment variable (read from `env`, or process.env when you leave it
//    out); `includeOperation` keeps the admin endpoints away from the agent.
export function createShopTools({ baseUrl, env, classifyOperation } = {}) {
  return apiTools(SHOP_OPENAPI, {
    baseUrl,
    namePrefix: "shop_",
    credentials: { shopKey: { env: "SHOP_API_KEY" } },
    ...(env !== undefined ? { env } : {}),
    includeOperation: (operation) => !operation.tags.includes("admin"),
    ...(classifyOperation !== undefined ? { classifyOperation } : {})
  });
}

// 3. The approval handler for writes: refunds up to $50 go through, cancellations go to billing.
export function refundDesk(asked = []) {
  return (request) => {
    asked.push(request);
    if (request.toolName === "shop_createRefund" && request.arguments.body.amountCents <= 5000) {
      return { approved: true, reason: "Refund within the desk limit.", reviewerId: "refund-desk" };
    }
    return { approved: false, reason: "Cancellations and large refunds go through the billing team.", reviewerId: "refund-desk" };
  };
}

// 4. The scripted model: look the order up, then refund it and try to cancel another one, then
//    answer. Arguments are grouped the way the imported schemas ask: { path: {...}, body: {...} }.
export const QUESTION = "Order 1002 arrived damaged: refund it in full. Also cancel order 1003, the customer changed their mind.";

export function createModel() {
  return liveOrScripted({
    scripted: {
      id: "scripted-shop",
      turns: [
        { content: "", toolCalls: [{ id: "call_get", name: "shop_getOrder", arguments: { path: { orderId: "1002" } } }] },
        (request) => {
          const [order] = lastToolOutputs(request);
          return {
            content: "",
            toolCalls: [
              {
                id: "call_refund",
                name: "shop_createRefund",
                arguments: { path: { orderId: "1002" }, body: { amountCents: order.output.body.totalCents, reason: "Arrived damaged" } }
              },
              { id: "call_cancel", name: "shop_cancelOrder", arguments: { path: { orderId: "1003" } } }
            ]
          };
        },
        (request) => {
          const outputs = toolOutputs(request);
          const refund = outputs.find((item) => item.name === "shop_createRefund").output;
          const cancel = outputs.find((item) => item.name === "shop_cancelOrder").output;
          const refunded = refund.status === 201 ? `Refunded $${(refund.body.amountCents / 100).toFixed(2)} on order 1002 (${refund.body.refundId}).` : "The refund failed.";
          const cancelled = cancel.approval === "rejected" ? ` Order 1003 was not cancelled: ${cancel.reason}` : " Order 1003 is cancelled.";
          return { content: refunded + cancelled };
        }
      ]
    },
    maxCalls: 3
  });
}

// 5. The agent. Every imported write (POST, PUT, PATCH, DELETE) asks `approveTool` on each call,
//    whatever the threshold; `approvalRiskThreshold` only decides reads an extension raised.
//    (`approveTool: null` runs with no handler, so every write is refused.)
export async function runShopAgent({
  baseUrl,
  env,
  model = createModel(),
  question = QUESTION,
  approveTool = refundDesk(),
  approvalRiskThreshold = "medium",
  classifyOperation,
  maxTurns,
  trace = new InMemoryTraceSink()
}) {
  const result = await runAgent(
    {
      id: "shop-support",
      name: "Shop support",
      instructions:
        "You handle order problems through the Shop API tools. Look orders up before you change them. " +
        "A tool result's `status` is the HTTP status: check it before you tell the customer anything.",
      model: model.id,
      tools: createShopTools({ baseUrl, env, classifyOperation })
    },
    question,
    {
      providers: [model],
      trace,
      approvalRiskThreshold,
      ...(approveTool ? { approveTool } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {})
    }
  );
  return { result, trace };
}

// 6. A local stand-in for the Shop API, so the recipe runs with no network. It checks the API key
//    and records every request it gets.
export async function startShopApi({ apiKey = "shop-demo-key-7f3a" } = {}) {
  const orders = {
    1002: { orderId: "1002", status: "delivered", totalCents: 1999 },
    1003: { orderId: "1003", status: "open", totalCents: 4500 }
  };
  const requests = [];
  let refunds = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, apiKey: req.headers["x-api-key"] ?? null, body: raw ? JSON.parse(raw) : null });
      const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body === undefined ? undefined : JSON.stringify(body));
      };
      if (req.headers["x-api-key"] !== apiKey) return send(401, { error: "bad or missing API key" });
      const url = new URL(req.url, "http://localhost");
      const [, version, collection, id, sub] = url.pathname.split("/");
      const order = orders[id];
      if (version !== "v1" || collection !== "orders") return send(404, { error: "no such route" });
      if (req.method === "GET" && id === undefined) return send(200, Object.values(orders));
      if (order === undefined) return send(404, { error: `order ${id} not found` });
      if (req.method === "GET" && sub === undefined) return send(200, order);
      if (req.method === "POST" && sub === "refunds") {
        refunds += 1;
        return send(201, { refundId: `rf_${refunds}`, orderId: id, amountCents: JSON.parse(raw).amountCents });
      }
      if (req.method === "DELETE" && sub === undefined) return send(204);
      return send(405, { error: "method not allowed" });
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    apiKey,
    requests,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      })
  };
}

if (isMain(import.meta.url)) {
  const api = await startShopApi();
  try {
    const { result } = await runShopAgent({
      baseUrl: api.baseUrl,
      env: { SHOP_API_KEY: api.apiKey },
      ...(isLive() ? { maxTurns: 1 } : {})
    });
    console.log("answer:", result.content);
    for (const call of result.toolResults) {
      const shown = call.ok ? `HTTP ${call.content.status} ${JSON.stringify(call.content.body)}` : call.error;
      console.log(`tool ${call.name} ok=${call.ok} -> ${shown}`);
    }
    console.log("api saw:", api.requests.map((request) => `${request.method} ${request.url}`).join("; "));
  } finally {
    await api.close();
  }
}
