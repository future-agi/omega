// The command behind "Check that it works" on the how-to "Call an HTTP endpoint". It runs the how-to's
// agent against three recorded OpenAI turns (a lookup, a refund and the answer), with a stand-in fetch
// and resolver, so nothing leaves the process. It prints what the how-to prints, then what the stand-in
// received. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/requests-toolkit-check.ts
import { MODELS } from "../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./requests-toolkit.ts";

/** A made-up key for the check, sent in `x-api-key` to the allowed origin. */
export const CHECK_KEY = "orders-check-key";

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "http_get", arguments: { url: "https://orders.example.com/v1/orders/{id}", pathParams: { id: "A-2" } } }]
    }, { tools: ["http_get", "http_post", "http_put", "http_patch", "http_delete"] }),
    replyExchange(MODELS.openai, {
      id: "02",
      toolCalls: [{
        id: "call_2",
        name: "http_post",
        arguments: { url: "https://orders.example.com/v1/orders/A-2/refunds", body: { amountCents: 2599 } }
      }]
    }, { toolResultIncludes: ["totalCents"] }),
    replyExchange(MODELS.openai, { id: "03", text: "Refunded $25.99 on order A-2 (rf_1)." }, {
      toolResultIncludes: ["rf_1"]
    })
  ]
};

export async function main() {
  const received: { method: string; url: string; key: string | null }[] = [];
  const run = await withReplay(fixture, () =>
    task({
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: async (url, init) => {
        const headers = new Headers(init.headers);
        received.push({ method: String(init.method), url, key: headers.get("x-api-key") });
        return init.method === "POST"
          ? Response.json({ refundId: "rf_1", amountCents: 2599 }, { status: 201 })
          : Response.json({ id: "A-2", status: "delivered", totalCents: 2599 });
      }
    })
  );
  console.log(`the API received: ${received.map((r) => `${r.method} ${new URL(r.url).pathname} (key ${r.key === CHECK_KEY ? "sent" : "missing"})`).join("; ")}`);
  return { ...run, received };
}

if (process.argv[1] === import.meta.filename) {
  process.env.ORDERS_API_KEY = CHECK_KEY;
  await main();
}
