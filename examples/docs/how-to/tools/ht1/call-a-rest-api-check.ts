// The command behind "Check that it works" on the how-to "Call a REST API". It starts the stand-in
// Orders API on loopback, sets ORDERS_API_KEY for this process only, and runs the how-to's agent
// against three recorded OpenAI turns: a lookup, a refund, and the answer. It prints what the how-to
// prints, then what the API received. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/call-a-rest-api-check.ts
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./call-a-rest-api.ts";
import { startOrdersServer } from "./orders-server.ts";

/** A made-up key for the check. The configured key is bound to the HTTP header. */
export const CHECK_KEY = "orders-check-key";

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "orders_getOrder", arguments: { path: { orderId: "A-2" } } }]
    }, { tools: ["orders_getOrder", "orders_refundOrder"] }),
    replyExchange(MODELS.openai, {
      id: "02",
      toolCalls: [{
        id: "call_2",
        name: "orders_refundOrder",
        arguments: { path: { orderId: "A-2" }, body: { amountCents: 2599, reason: "Arrived broken." } }
      }]
    }, { toolResultIncludes: ['"totalCents":2599'] }),
    replyExchange(MODELS.openai, { id: "03", text: "Refunded $25.99 on order A-2 (rf_1)." }, {
      toolResultIncludes: ['"refundId":"rf_1"']
    })
  ]
};

export async function main() {
  const server = await startOrdersServer(CHECK_KEY);
  const previous = process.env.ORDERS_API_KEY;
  process.env.ORDERS_API_KEY = CHECK_KEY;
  try {
    const run = await withReplay(fixture, () => task(server.baseUrl));
    const seen = server.requests.map((r) => `${r.method} ${r.url} (key ${r.apiKey === CHECK_KEY ? "sent" : "missing"})`);
    console.log(`the API received: ${seen.join("; ")}`);
    return { ...run, apiRequests: server.requests };
  } finally {
    if (previous === undefined) delete process.env.ORDERS_API_KEY;
    else process.env.ORDERS_API_KEY = previous;
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
