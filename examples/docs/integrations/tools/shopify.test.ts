// The Shopify agent: the model searches for an order, asks to add a note, approveTool approves it, and the note
// reaches Shopify with the token in its header. A product update is refused before any request leaves.
// Shopify's answers are served by a stand-in fetch in the Admin GraphQL response format; the model's turns are
// replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./shopify.ts";

// Plainly fake values for the fixture; the tools only pass the token through.
const FIXTURE_TOKEN = "shopify-fixture-not-a-token";
const ENV = { SHOPIFY_SHOP: "fixture-shop", SHOPIFY_ACCESS_TOKEN: FIXTURE_TOKEN };

interface ShopifyCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: { query: string; variables: Record<string, unknown> };
}

const SEARCH_REPLY = {
  data: {
    orders: {
      nodes: [{ id: "gid://shopify/Order/77", name: "#1077", createdAt: "2024-03-01T00:00:00Z", displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED", tags: [], currentTotalPriceSet: { shopMoney: { amount: "12.50", currencyCode: "USD" } } }],
      pageInfo: { hasNextPage: false, endCursor: "c1" }
    }
  }
};
const NOTE_REPLY = { data: { orderUpdate: { order: { id: "gid://shopify/Order/77", name: "#1077", note: "packed and ready to ship", tags: [] }, userErrors: [] } } };

/** Answer requests to fixture-shop.myshopify.com from the stand-in for the length of `run`; pass the rest on. */
async function withShopify<T>(run: () => Promise<T>): Promise<{ result: T; calls: ShopifyCall[] }> {
  const calls: ShopifyCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "fixture-shop.myshopify.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const body = JSON.parse(String(init?.body)) as ShopifyCall["body"];
    calls.push({ method: init?.method ?? "GET", url, headers, body });
    const reply = body.query.includes("orders(") ? SEARCH_REPLY : body.query.includes("orderUpdate") ? NOTE_REPLY : { errors: [{ message: "unexpected", extensions: { code: "INTERNAL_SERVER_ERROR" } }] };
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(write: "note" | "update") {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "shopify_search_orders", arguments: { query: "name:#1077" } }] }),
    write === "note"
      ? replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "shopify_add_order_note", arguments: { id: "77", note: "packed and ready to ship" } }] })
      : replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "shopify_update_product", arguments: { id: "1001", status: "ARCHIVED" } }] }),
    replyExchange(MODELS.openai, { id: "03", text: write === "note" ? "Added the note to order #1077." : "Changing the product needs a person to approve it." })
  ];
}

test("the agent finds the order, and the approved note reaches Shopify", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("note") }, () => withShopify(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added the note to order #1077.");
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.method, "POST");
    assert.equal(call.url.pathname, "/admin/api/2026-10/graphql.json");
    assert.equal(call.headers["X-Shopify-Access-Token"], FIXTURE_TOKEN);
  }
  assert.equal(calls[0]!.body.variables.query, "name:#1077");
  assert.deepEqual(calls[1]!.body.variables, { input: { id: "gid://shopify/Order/77", note: "packed and ready to ship" } });

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(found.results[0].name, "#1077");
  assert.equal(found.truncated, false);
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: shopify_add_order_note (high) yes",
    "shopify_search_orders: ok",
    "shopify_add_order_note: ok",
    "answer: Added the note to order #1077."
  ]);
});

test("a product update is refused and never reaches Shopify", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("update") }, () => withShopify(() => main(ENV)));

  assert.equal(run.calls.length, 1);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: shopify_update_product (high) no",
    "shopify_search_orders: ok",
    "shopify_update_product: refused"
  ]);
});

test("the model is offered the Shopify tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("note") }, () => withShopify(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("shopify_"));
  assert.equal(offered.length, 9);
});

test("without SHOPIFY_SHOP and SHOPIFY_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set SHOPIFY_SHOP/);
  await assert.rejects(main({ SHOPIFY_SHOP: "fixture-shop" }), /SHOPIFY_ACCESS_TOKEN/);
});
