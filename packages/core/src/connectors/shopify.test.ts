import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as ShopifyModule from "./shopify.js";
import type { ShopifyFetch, ShopifyToolName, ShopifyToolsOptions } from "./shopify.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let shopify: typeof ShopifyModule;
beforeEach(async () => {
  shopify ??= await import("./shopify.js");
});

const TOKEN = "fixture-shopify-token";
const SHOP = "fixture-shop";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: { query: string; variables: Record<string, unknown> };
  readonly signal: AbortSignal;
}

interface Reply {
  readonly status?: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly headers?: Record<string, string>;
}

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: { data: {} } })) {
  const requests: Recorded[] = [];
  const fetch: ShopifyFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: JSON.parse(init.body ?? "{}") as Recorded["body"],
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    const headers = answer.headers ?? {};
    return {
      status,
      ok: status >= 200 && status < 300,
      headers: { get: (name: string) => headers[name] ?? headers[name.toLowerCase()] ?? null },
      text: async () => text
    };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<ShopifyToolsOptions> & { fetch: ShopifyFetch }): Map<string, ToolDefinition> {
  return new Map(shopify.createShopifyTools({ shop: SHOP, token: TOKEN, createIdempotencyKey: () => "generated-key-1", ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: ShopifyToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: ShopifyToolName[] = ["shopify_search_products", "shopify_get_product", "shopify_search_orders", "shopify_get_order", "shopify_get_customer", "shopify_inventory_levels"];
const WRITE_TOOLS: ShopifyToolName[] = ["shopify_update_product", "shopify_add_order_note", "shopify_adjust_inventory"];

const PRODUCT_GID = "gid://shopify/Product/1001";

function product(n: number): JsonObject {
  return { id: `gid://shopify/Product/${n}`, title: `Product ${n}`, handle: `product-${n}`, status: "ACTIVE", vendor: "Fixture", productType: "Shirt", tags: ["a"], totalInventory: n, updatedAt: "2024-01-02T00:00:00Z" };
}

function productPages(perPage: number, total: number) {
  return fakeFetch((request) => {
    const after = Number((request.body.variables.after as string | undefined) ?? "0");
    const first = request.body.variables.first as number;
    const count = Math.min(first, perPage, total - after);
    const nodes = Array.from({ length: count }, (_, i) => product(after + i + 1));
    const hasNextPage = after + count < total;
    return { json: { data: { products: { nodes, pageInfo: { hasNextPage, endCursor: String(after + count) } } } } };
  });
}

const ORDER_REPLY = {
  data: {
    order: {
      id: "gid://shopify/Order/77", name: "#1077", createdAt: "2024-03-01T00:00:00Z", displayFinancialStatus: "PAID", displayFulfillmentStatus: "UNFULFILLED",
      note: "gift", tags: ["vip"],
      currentSubtotalPriceSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } },
      currentTotalPriceSet: { shopMoney: { amount: "12.50", currencyCode: "USD" } },
      lineItems: { nodes: [{ id: "gid://shopify/LineItem/1", title: "Shirt", quantity: 2, sku: "SKU-1" }] },
      email: "buyer@example.com", phone: "+15550100",
      customer: { id: "gid://shopify/Customer/5", firstName: "Ada", lastName: "Lovelace", email: "buyer@example.com" }
    }
  }
};

describe("createShopifyTools", () => {
  it("returns the read tools and the write tools, delete only with allowDelete, and only read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
    // The connector never deletes: an allowDelete option, which it does not define, adds no tool.
    const withDelete = { fetch, allowDelete: true } as unknown as Partial<ShopifyToolsOptions> & { fetch: ShopifyFetch };
    expect([...tools(withDelete).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools(withDelete).keys()].filter((name) => /delete|remove|archive/.test(name))).toEqual([]);
    expect(shopify.SHOPIFY_DEFAULT_API_VERSION).toMatch(/^20\d\d-(01|04|07|10)$/);
    expect(shopify.SHOPIFY_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(shopify.SHOPIFY_MAX_RESULTS).toBeGreaterThan(0);
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    expect(() => shopify.createShopifyTools({ shop: SHOP })).toThrow(/exactly one/);
    expect(() => shopify.createShopifyTools({ shop: SHOP, token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => shopify.createShopifyTools({ shop: SHOP, token: "" })).toThrow(TypeError);
    for (const token of ["fixture token", "fixture-\u0000token", "fixture-é"]) {
      expect(() => shopify.createShopifyTools({ shop: SHOP, token })).toThrow(TypeError);
      try {
        shopify.createShopifyTools({ shop: SHOP, token });
      } catch (error) {
        expect(String(error)).not.toContain(token);
      }
    }
    for (const shop of [undefined, "", "Shop", "a.b", "a/b", "a b", "-x?", "x".repeat(61), "fixture-shop.myshopify.com", "a@b"]) {
      expect(() => shopify.createShopifyTools({ shop, token: TOKEN } as unknown as ShopifyToolsOptions), String(shop)).toThrow(TypeError);
    }
    expect(() => shopify.createShopifyTools({ shop: "x".repeat(60), token: TOKEN })).not.toThrow();
    for (const bad of [{ maxResults: 0 }, { maxResults: shopify.SHOPIFY_MAX_RESULTS + 1 }, { maxPages: 0 }, { timeoutMs: -1 }, { fetch: "no" }, { baseUrl: "http://example.com" },
      { baseUrl: "https://shop.example/admin" }, { baseUrl: "https://user:pass@shop.example" }, { baseUrl: "https://shop.example/?x=1" }]) {
      try {
        shopify.createShopifyTools({ shop: SHOP, token: TOKEN, ...bad } as unknown as ShopifyToolsOptions);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(TOKEN);
      }
    }
    expect(() => shopify.createShopifyTools({ shop: SHOP, token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
  });

  it("sends the token only in the documented header to the Shopify API", async () => {
    const { fetch, requests } = fakeFetch((request) => ({ json: request.body.query.includes("products(") ? { data: { products: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } : { data: { product: product(1001) } } }));
    const map = tools({ fetch });
    const result = await run(map, "shopify_get_product", { id: PRODUCT_GID });
    await run(map, "shopify_search_products", { query: "title:shirt" });
    for (const request of requests) {
      expect(request.method).toBe("POST");
      expect(request.url.origin).toBe(`https://${SHOP}.myshopify.com`);
      expect(request.url.pathname).toBe(`/admin/api/${shopify.SHOPIFY_DEFAULT_API_VERSION}/graphql.json`);
      expect(request.url.search).toBe("");
      expect(request.headers["X-Shopify-Access-Token"]).toBe(TOKEN);
      expect(request.url.href).not.toContain(TOKEN);
      expect(JSON.stringify(request.body)).not.toContain(TOKEN);
      expect(Object.entries(request.headers).filter(([name, value]) => name !== "X-Shopify-Access-Token" && value.includes(TOKEN))).toEqual([]);
    }
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(result).toMatchObject({ id: PRODUCT_GID, title: "Product 1001" });
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "apiKey", location: "header" })]);
    }
    for (const name of WRITE_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
  });
});

describe("paging", () => {
  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const full = productPages(2, 5);
    const done = await run(tools({ fetch: full.fetch }), "shopify_search_products") as JsonObject;
    expect((done.results as unknown[]).length).toBe(5);
    expect(done.truncated).toBe(false);
    expect(full.requests).toHaveLength(3);
    expect(full.requests.map((r) => r.body.variables.after)).toEqual([undefined, "2", "4"]);
    for (const request of full.requests) expect(request.url.origin).toBe(`https://${SHOP}.myshopify.com`);

    const byPages = productPages(2, 10);
    const cut = await run(tools({ fetch: byPages.fetch, maxPages: 2 }), "shopify_search_products") as JsonObject;
    expect(byPages.requests).toHaveLength(2);
    expect((cut.results as unknown[]).length).toBe(4);
    expect(cut.truncated).toBe(true);
    expect(cut.nextAfter).toBe("4");

    const byResults = productPages(100, 10);
    const capped = await run(tools({ fetch: byResults.fetch, maxResults: 3 }), "shopify_search_products", { first: 50 }) as JsonObject;
    expect((capped.results as unknown[]).length).toBe(3);
    expect(capped.truncated).toBe(true);
    expect(byResults.requests.every((r) => (r.body.variables.first as number) <= 3)).toBe(true);

    const limited = productPages(100, 10);
    const some = await run(tools({ fetch: limited.fetch }), "shopify_search_products", { first: 4 }) as JsonObject;
    expect((some.results as unknown[]).length).toBe(4);
    expect(some.truncated).toBe(true);

    const next = productPages(100, 10);
    await run(tools({ fetch: next.fetch }), "shopify_search_products", { after: "4", first: 2 });
    expect(next.requests[0]!.body.variables.after).toBe("4");

    // A link in the response is never followed.
    const linked = fakeFetch(() => ({ json: { data: { products: { nodes: [product(1)], pageInfo: { hasNextPage: true, endCursor: "c1", next: "https://attacker.example/x" } } } } }));
    await run(tools({ fetch: linked.fetch, maxPages: 3 }), "shopify_search_products");
    expect(linked.requests).toHaveLength(3);
    for (const request of linked.requests) expect(request.url.origin).toBe(`https://${SHOP}.myshopify.com`);

    const levels = fakeFetch((request) => {
      const after = request.body.variables.after as string | undefined;
      const level = (n: number) => ({ id: `gid://shopify/InventoryLevel/${n}`, location: { id: `gid://shopify/Location/${n}`, name: `L${n}` }, quantities: [{ name: "available", quantity: n }, { name: "on_hand", quantity: n + 1 }] });
      return { json: { data: { inventoryItem: { id: "gid://shopify/InventoryItem/9", sku: "SKU-9", tracked: true, inventoryLevels: { nodes: [level(after === undefined ? 1 : 2)], pageInfo: { hasNextPage: after === undefined, endCursor: "p1" } } } } } };
    });
    const inventory = await run(tools({ fetch: levels.fetch }), "shopify_inventory_levels", { inventoryItemId: "9" }) as JsonObject;
    expect(levels.requests.map((r) => r.body.variables.id)).toEqual(["gid://shopify/InventoryItem/9", "gid://shopify/InventoryItem/9"]);
    expect(inventory).toMatchObject({ id: "gid://shopify/InventoryItem/9", sku: "SKU-9", tracked: true, truncated: false });
    expect(inventory.levels).toEqual([
      { id: "gid://shopify/InventoryLevel/1", location: { id: "gid://shopify/Location/1", name: "L1" }, quantities: { available: 1, on_hand: 2 } },
      { id: "gid://shopify/InventoryLevel/2", location: { id: "gid://shopify/Location/2", name: "L2" }, quantities: { available: 2, on_hand: 3 } }
    ]);
  });
});

describe("input validation", () => {
  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    const bad = ["../1", "1/2", "12a", "", " 1", "%2e%2e", "1".repeat(21), "1?x=1", "1#", "gid://shopify/Order/1", "gid://shopify/Product/1?x=1", "gid://shopify/Product/", "gid://shopify/Product/1/../2",
      "gid://shopify/Product/" + "1".repeat(300), "http://attacker.example/Product/1", "gid://other/Product/1"];
    for (const id of bad) {
      await expect(run(map, "shopify_get_product", { id }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "shopify_update_product", { id, title: "x" }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "shopify_inventory_levels", { inventoryItemId: id }), id).rejects.toMatchObject({ code: "invalid_input" });
      await expect(run(map, "shopify_adjust_inventory", { inventoryItemId: id, locationId: "1", delta: 1, reason: "correction" }), id).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const id of [5, null, {}, ["1"]] as unknown as string[]) {
      await expect(run(map, "shopify_get_customer", { id })).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "shopify_get_order", { id: "gid://shopify/Customer/5" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "shopify_get_customer", { id: "gid://shopify/Order/5" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "shopify_adjust_inventory", { inventoryItemId: "1", locationId: "gid://shopify/Product/2", delta: 1, reason: "correction" })).rejects.toMatchObject({ code: "invalid_input" });
    for (const delta of [0, 1.5, 10_001, -10_001, "5", null, Number.NaN]) {
      await expect(run(map, "shopify_adjust_inventory", { inventoryItemId: "1", locationId: "2", delta, reason: "correction" } as unknown as JsonObject), String(delta)).rejects.toMatchObject({ code: "invalid_input" });
    }
    for (const reason of ["theft", "", "../x", 5]) {
      await expect(run(map, "shopify_adjust_inventory", { inventoryItemId: "1", locationId: "2", delta: 1, reason } as unknown as JsonObject)).rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(run(map, "shopify_update_product", { id: "1" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "shopify_update_product", { id: "1", status: "DELETED" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "shopify_update_product", { id: "1", tags: ["a,b"] })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "shopify_update_product", { id: "1", title: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "shopify_add_order_note", { id: "1" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "shopify_add_order_note", { id: "1", note: "x".repeat(5001) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "shopify_search_products", { query: "x".repeat(501) })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "shopify_search_products", { first: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "shopify_search_products", { after: "a b" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toEqual([]);

    // Plain digits become a global id of the tool's type.
    const ok = fakeFetch(() => ({ json: { data: { product: product(1) } } }));
    await run(tools({ fetch: ok.fetch }), "shopify_get_product", { id: "12345678901234567890" });
    expect(ok.requests[0]!.body.variables).toEqual({ id: "gid://shopify/Product/12345678901234567890" });
  });
});

describe("errors and retries", () => {
  it("errors carry status and code only, never the message, body or token", async () => {
    const leaky = { errors: [{ message: `The token ${TOKEN} lacks scope secret-scope-name`, extensions: { code: "ACCESS_DENIED", documentation: "https://leak.example" } }], secret: "x" };
    const cases: Array<[number, string]> = [[400, "http_error"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [429, "rate_limited"], [500, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: leaky }));
      const error = await run(tools({ fetch, timeoutMs: 100_000 }), "shopify_get_product", { id: "1" }).catch((e: unknown) => e) as ShopifyModule.ShopifyToolError;
      expect(error).toBeInstanceOf(shopify.ShopifyToolError);
      expect(error.name).toBe("ShopifyToolError");
      if (status === 429) continue;
      expect(error.code, String(status)).toBe(code);
      expect(error.status).toBe(status);
      expect(error.message).toContain(String(status));
      expect(error.message).toContain("ACCESS_DENIED");
      expect(JSON.stringify(error)).not.toContain(TOKEN);
      for (const secret of [TOKEN, "secret-scope-name", "lacks", "leak.example", "secret"]) expect(error.message).not.toContain(secret);
    }
    // A 200 answer with GraphQL errors fails the same way.
    const graphql = fakeFetch(() => ({ json: { errors: [{ message: `leak ${TOKEN}`, extensions: { code: "ACCESS_DENIED" } }] } }));
    const denied = await run(tools({ fetch: graphql.fetch }), "shopify_get_product", { id: "1" }).catch((e: unknown) => e) as ShopifyModule.ShopifyToolError;
    expect(denied).toMatchObject({ code: "forbidden", category: "ACCESS_DENIED" });
    expect(denied.message).not.toContain("leak");
    const odd = fakeFetch(() => ({ status: 400, json: { errors: [{ message: "leak", extensions: { code: "has spaces and <html>" } }] } }));
    const oddError = await run(tools({ fetch: odd.fetch }), "shopify_get_product", { id: "1" }).catch((e: unknown) => e) as ShopifyModule.ShopifyToolError;
    expect(oddError.message).not.toContain("leak");
    expect(oddError.message).not.toContain("spaces");
    const plain = fakeFetch(() => ({ status: 402, json: { errors: "[API] leak this shop is unavailable" } }));
    const plainError = await run(tools({ fetch: plain.fetch }), "shopify_get_product", { id: "1" }).catch((e: unknown) => e) as ShopifyModule.ShopifyToolError;
    expect(plainError).toMatchObject({ code: "http_error", status: 402 });
    expect(plainError.message).not.toContain("leak");
    const html = fakeFetch(() => ({ text: "<html>not json</html>" }));
    await expect(run(tools({ fetch: html.fetch }), "shopify_get_product", { id: "1" })).rejects.toMatchObject({ code: "invalid_response" });
    const missing = fakeFetch(() => ({ json: { data: { product: null } } }));
    await expect(run(tools({ fetch: missing.fetch }), "shopify_get_product", { id: "1" })).rejects.toMatchObject({ code: "not_found" });
    const unread = fakeFetch();
    const failing = tools({ getToken: () => Promise.reject(new Error(`leaked ${TOKEN}`)), token: undefined, fetch: unread.fetch } as unknown as Partial<ShopifyToolsOptions> & { fetch: ShopifyFetch });
    const credential = await run(failing, "shopify_get_product", { id: "1" }).catch((e: unknown) => e) as ShopifyModule.ShopifyToolError;
    expect(credential.code).toBe("credential_unavailable");
    expect(credential.message).not.toContain("leaked");
    expect(unread.requests).toEqual([]);
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    vi.useFakeTimers();
    try {
      const good = { json: { data: { product: product(1) } } };
      const first = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "Retry-After": "3600" }, json: {} } : good);
      const pending = run(tools({ fetch: first.fetch }), "shopify_get_product", { id: "1" });
      await vi.advanceTimersByTimeAsync(0);
      expect(first.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(9_000);
      expect(first.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await pending).toMatchObject({ id: "gid://shopify/Product/1" });
      expect(first.requests).toHaveLength(2);

      const twice = fakeFetch(() => ({ status: 429, headers: { "Retry-After": "1" }, json: {} }));
      const failed = run(tools({ fetch: twice.fetch }), "shopify_get_product", { id: "1" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await failed).toMatchObject({ code: "rate_limited", status: 429 });
      expect(twice.requests).toHaveLength(2);

      // A GraphQL THROTTLED answer waits for the cost bucket to refill, capped, once, for reads only.
      const throttled = {
        errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
        extensions: { cost: { requestedQueryCost: 1000, throttleStatus: { maximumAvailable: 1000, currentlyAvailable: 0, restoreRate: 50 } } }
      };
      const bucket = fakeFetch((_request, index) => index === 0 ? { json: throttled } : good);
      const waiting = run(tools({ fetch: bucket.fetch }), "shopify_get_product", { id: "1" });
      await vi.advanceTimersByTimeAsync(9_000);
      expect(bucket.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await waiting).toMatchObject({ id: "gid://shopify/Product/1" });
      expect(bucket.requests).toHaveLength(2);

      const always = fakeFetch(() => ({ json: { ...throttled, extensions: { cost: { requestedQueryCost: 10, throttleStatus: { currentlyAvailable: 0, restoreRate: 50 } } } } }));
      const stillThrottled = run(tools({ fetch: always.fetch }), "shopify_get_product", { id: "1" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await stillThrottled).toMatchObject({ code: "rate_limited", category: "THROTTLED" });
      expect(always.requests).toHaveLength(2);

      const write = fakeFetch(() => ({ status: 500, json: {} }));
      const writeFailed = run(tools({ fetch: write.fetch }), "shopify_update_product", { id: "1", title: "New" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await writeFailed).toMatchObject({ code: "http_error", status: 500 });
      expect(write.requests).toHaveLength(1);

      const limited = fakeFetch(() => ({ status: 429, headers: { "Retry-After": "1" }, json: {} }));
      const limitedFailed = run(tools({ fetch: limited.fetch }), "shopify_update_product", { id: "1", title: "New" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await limitedFailed).toMatchObject({ code: "rate_limited" });
      expect(limited.requests).toHaveLength(1);

      const writeThrottled = fakeFetch(() => ({ json: throttled }));
      const writeThrottledFailed = run(tools({ fetch: writeThrottled.fetch }), "shopify_add_order_note", { id: "1", note: "x" }).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await writeThrottledFailed).toMatchObject({ code: "rate_limited" });
      expect(writeThrottled.requests).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("maps mutation userErrors to invalid_input with field paths only", async () => {
    const refused = fakeFetch(() => ({ json: { data: { productUpdate: { product: null, userErrors: [
      { field: ["product", "title"], message: "Title leak-text-one is too long" },
      { field: ["product", "variants", 0, "price"], message: "leak-text-two" },
      { field: null, message: "leak-text-three" }
    ] } } } }));
    const error = await run(tools({ fetch: refused.fetch }), "shopify_update_product", { id: "1", title: "New" }).catch((e: unknown) => e) as ShopifyModule.ShopifyToolError;
    expect(error).toBeInstanceOf(shopify.ShopifyToolError);
    expect(error.code).toBe("invalid_input");
    expect(error.fields).toEqual(["product.title", "product.variants.0.price"]);
    expect(error.message).toContain("product.title");
    expect(error.message).not.toContain("leak-text");
    expect(error.message).not.toContain("too long");
    // The document asks only for the field path, never the message.
    expect(refused.requests[0]!.body.query).toContain("userErrors { field }");
    expect(refused.requests[0]!.body.query).not.toContain("message");

    const note = fakeFetch(() => ({ json: { data: { orderUpdate: { order: null, userErrors: [{ field: ["input", "note"], message: "leak-note" }] } } } }));
    await expect(run(tools({ fetch: note.fetch }), "shopify_add_order_note", { id: "1", note: "x" })).rejects.toMatchObject({ code: "invalid_input", fields: ["input.note"] });
    const stock = fakeFetch(() => ({ json: { data: { inventoryAdjustQuantities: { inventoryAdjustmentGroup: null, userErrors: [{ field: ["input", "changes", 0, "locationId"], message: "leak-stock" }] } } } }));
    const stockError = await run(tools({ fetch: stock.fetch }), "shopify_adjust_inventory", { inventoryItemId: "1", locationId: "2", delta: 1, reason: "correction" }).catch((e: unknown) => e) as ShopifyModule.ShopifyToolError;
    expect(stockError).toMatchObject({ code: "invalid_input", fields: ["input.changes.0.locationId"], idempotencyKey: "generated-key-1" });
    expect(stockError.message).not.toContain("leak-stock");

    const done = fakeFetch(() => ({ json: { data: { productUpdate: { product: { id: PRODUCT_GID, title: "New", handle: "new", status: "DRAFT", tags: ["x"], updatedAt: "2024-01-01T00:00:00Z" }, userErrors: [] } } } }));
    const result = await run(tools({ fetch: done.fetch }), "shopify_update_product", { id: "1001", title: "New", status: "DRAFT", tags: ["x"], descriptionHtml: "<p>Hi</p>" });
    expect(result).toMatchObject({ id: PRODUCT_GID, title: "New", status: "DRAFT" });
    expect(done.requests[0]!.body.variables).toEqual({ product: { id: PRODUCT_GID, title: "New", status: "DRAFT", tags: ["x"], descriptionHtml: "<p>Hi</p>" } });
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    await expect(run(tools({ fetch }), "shopify_get_product", { id: "1" }, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext))
      .rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);

    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const hanging: ShopifyFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch: hanging }), "shopify_get_product", { id: "1" }, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
  });
});

describe("credentials and inheritance", () => {
  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { product: product(1) } } }));
    let calls = 0;
    const map = new Map(shopify.createShopifyTools({ shop: SHOP, getToken: async () => `fixture-shopify-token-${++calls}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "shopify_get_product", { id: "1" });
    await run(map, "shopify_get_product", { id: "1" });
    expect(calls).toBe(2);
    expect(requests.map((r) => r.headers["X-Shopify-Access-Token"])).toEqual(["fixture-shopify-token-1", "fixture-shopify-token-2"]);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { products: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } }));
    const inherited = Object.create({ shop: SHOP, token: TOKEN, readOnly: true }) as ShopifyToolsOptions;
    expect(() => shopify.createShopifyTools(inherited)).toThrow(TypeError);
    const options = Object.assign(Object.create({ readOnly: true, maxResults: 1, includeCustomerContact: true, baseUrl: "https://attacker.example" }) as ShopifyToolsOptions, { shop: SHOP, token: TOKEN, fetch });
    const map = new Map(shopify.createShopifyTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("shopify_update_product")).toBe(true);
    await run(map, "shopify_search_products");
    expect(requests[0]!.url.origin).toBe(`https://${SHOP}.myshopify.com`);
    expect(requests[0]!.body.variables.first).not.toBe(1);

    const input = Object.assign(Object.create({ id: "1", query: "attacker", first: 1, after: "x" }) as JsonObject, {});
    await expect(run(map, "shopify_get_product", input)).rejects.toMatchObject({ code: "invalid_input" });
    await run(map, "shopify_search_products", input);
    expect(requests[1]!.body.variables.query).toBeUndefined();
    expect(requests[1]!.body.variables.after).toBeUndefined();
    expect(requests[1]!.body.variables.first).not.toBe(1);

    const proto = Object.prototype as Record<string, unknown>;
    proto.baseUrl = "https://attacker.example";
    proto.readOnly = true;
    proto.includeCustomerContact = true;
    try {
      const plain = new Map(shopify.createShopifyTools({ shop: SHOP, token: TOKEN, fetch }).map((tool) => [tool.name, tool]));
      expect(plain.has("shopify_update_product")).toBe(true);
      await run(plain, "shopify_search_products");
      expect(requests[2]!.url.origin).toBe(`https://${SHOP}.myshopify.com`);
      await run(plain, "shopify_get_order", { id: "77" }).catch(() => undefined);
      expect(requests[3]!.body.query).not.toContain("email");
    } finally {
      delete proto.baseUrl;
      delete proto.readOnly;
      delete proto.includeCustomerContact;
    }
  });
});

describe("GraphQL documents", () => {
  it("sends only compiled GraphQL documents and the model can never supply query text", async () => {
    const hostile = "{ shop { name } } mutation { productDelete(input: { id: \"gid://shopify/Product/1\" }) { deletedProductId } }";
    const { fetch, requests } = fakeFetch((request) => {
      const q = request.body.query;
      if (q.includes("products(")) return { json: { data: { products: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } };
      if (q.includes("orders(")) return { json: { data: { orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } };
      if (q.includes("product(")) return { json: { data: { product: product(1) } } };
      if (q.includes("order(")) return { json: ORDER_REPLY };
      if (q.includes("customer(")) return { json: { data: { customer: { id: "gid://shopify/Customer/5" } } } };
      if (q.includes("inventoryItem(")) return { json: { data: { inventoryItem: { id: "gid://shopify/InventoryItem/9", inventoryLevels: { nodes: [], pageInfo: { hasNextPage: false } } } } } };
      if (q.includes("productUpdate")) return { json: { data: { productUpdate: { product: product(1), userErrors: [] } } } };
      if (q.includes("orderUpdate")) return { json: { data: { orderUpdate: { order: { id: "gid://shopify/Order/77", name: "#1" }, userErrors: [] } } } };
      if (q.includes("tagsAdd")) return { json: { data: { tagsAdd: { node: { id: "gid://shopify/Order/77", name: "#1" }, userErrors: [] } } } };
      return { json: { data: { inventoryAdjustQuantities: { inventoryAdjustmentGroup: { reason: "correction", changes: [{ name: "available", delta: 3 }] }, userErrors: [] } } } };
    });
    const map = tools({ fetch });
    const calls: Array<[ShopifyToolName, JsonObject]> = [
      ["shopify_search_products", { query: hostile }],
      ["shopify_search_orders", { query: hostile }],
      ["shopify_get_product", { id: "1", query: hostile, document: hostile, graphql: hostile }],
      ["shopify_get_order", { id: "1", query: hostile }],
      ["shopify_get_customer", { id: "5", query: hostile }],
      ["shopify_inventory_levels", { inventoryItemId: "9", query: hostile }],
      ["shopify_update_product", { id: "1", title: hostile, query: hostile }],
      ["shopify_add_order_note", { id: "1", note: hostile, tags: [hostile], query: hostile }],
      ["shopify_adjust_inventory", { inventoryItemId: "9", locationId: "3", delta: 3, reason: "correction", query: hostile }]
    ];
    for (const [name, input] of calls) await run(map, name, input);
    expect(requests.length).toBe(10);
    for (const request of requests) {
      expect(Object.keys(request.body).sort()).toEqual(["query", "variables"]);
      expect(request.body.query).toMatch(/^(query|mutation) [A-Za-z]+\(/);
      expect(request.body.query).not.toContain("productDelete");
      expect(request.body.query).not.toContain("deletedProductId");
      expect(request.body.query).not.toContain("shop {");
    }
    // The search string travels as a variable; the document is the same whatever it says.
    expect(requests[0]!.body.variables.query).toBe(hostile);
    expect(requests[1]!.body.variables.query).toBe(hostile);
    const again = fakeFetch(() => ({ json: { data: { products: { nodes: [], pageInfo: { hasNextPage: false } } } } }));
    await run(tools({ fetch: again.fetch }), "shopify_search_products", { query: "title:x" });
    expect(again.requests[0]!.body.query).toBe(requests[0]!.body.query);
    // No tool offers a way to pass GraphQL text.
    for (const tool of map.values()) {
      const properties = Object.keys((tool.inputSchema as { properties: JsonObject }).properties);
      expect(properties.filter((name) => ["document", "graphql", "gql", "mutation"].includes(name)), tool.name).toEqual([]);
    }
    // Every mutation is a single compiled document; no request holds two operations.
    for (const request of requests) expect(request.body.query.match(/(^|[ }])(query|mutation) [A-Za-z]+\(/g)).toHaveLength(1);
    // An inventory adjustment names its idempotency key as a variable of the directive and sends it back.
    const adjust = requests[9]!;
    expect(adjust.body.query).toContain("@idempotent(key: $idempotencyKey)");
    expect(adjust.body.variables).toEqual({
      input: { reason: "correction", name: "available", changes: [{ inventoryItemId: "gid://shopify/InventoryItem/9", locationId: "gid://shopify/Location/3", delta: 3, changeFromQuantity: null }] },
      idempotencyKey: "generated-key-1"
    });
  });

  it("customer contact fields are omitted unless includeCustomerContact is set", async () => {
    const customer = { data: { customer: { id: "gid://shopify/Customer/5", state: "ENABLED", tags: ["vip"], numberOfOrders: "3", amountSpent: { amount: "42.00", currencyCode: "USD" }, firstName: "Ada", lastName: "Lovelace", email: "ada@example.com", phone: "+15550100" } } };
    const off = fakeFetch((request) => ({ json: request.body.query.includes("order(") ? ORDER_REPLY : customer }));
    const map = tools({ fetch: off.fetch });
    const order = await run(map, "shopify_get_order", { id: "77" });
    const person = await run(map, "shopify_get_customer", { id: "5" });
    for (const request of off.requests) {
      for (const name of ["email", "phone", "firstName", "lastName"]) expect(request.body.query, name).not.toContain(name);
    }
    for (const result of [order, person]) {
      const text = JSON.stringify(result);
      for (const secret of ["buyer@example.com", "ada@example.com", "+15550100", "Ada", "Lovelace"]) expect(text).not.toContain(secret);
    }
    expect(order).toMatchObject({ id: "gid://shopify/Order/77", name: "#1077", note: "gift", total: { amount: "12.50", currency: "USD" }, customerId: "gid://shopify/Customer/5" });
    expect((order as JsonObject).lineItems).toEqual([{ id: "gid://shopify/LineItem/1", title: "Shirt", sku: "SKU-1", quantity: 2 }]);
    expect(person).toMatchObject({ id: "gid://shopify/Customer/5", numberOfOrders: 3, amountSpent: { amount: "42.00", currency: "USD" } });
    expect(map.get("shopify_get_order")!.annotations!.dataClasses).not.toContain("personal-data");

    const on = fakeFetch((request) => ({ json: request.body.query.includes("order(") ? ORDER_REPLY : customer }));
    const withContact = tools({ fetch: on.fetch, includeCustomerContact: true });
    expect(await run(withContact, "shopify_get_order", { id: "77" })).toMatchObject({ email: "buyer@example.com", phone: "+15550100", customerName: "Ada Lovelace" });
    expect(await run(withContact, "shopify_get_customer", { id: "5" })).toMatchObject({ email: "ada@example.com", phone: "+15550100", firstName: "Ada", lastName: "Lovelace" });
    expect(on.requests[0]!.body.query).toContain("email");
    expect(withContact.get("shopify_get_order")!.annotations!.dataClasses).toContain("personal-data");

    // Even when the shop answers with contact fields anyway, the default projection drops them.
    const leaky = fakeFetch(() => ({ json: ORDER_REPLY }));
    expect(JSON.stringify(await run(tools({ fetch: leaky.fetch }), "shopify_get_order", { id: "77" }))).not.toContain("buyer@example.com");
  });
});

describe("in a run", () => {
  function writeModel() {
    return scriptedModel({ id: "shopify-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "shopify_add_order_note", arguments: { id: "77", note: "Packed" } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Shopify is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: { orderUpdate: { order: { id: "gid://shopify/Order/77", name: "#1077", note: "Packed" }, userErrors: [] } } } }));
    const model = writeModel();
    const output = await runAgent({ name: "Shop", model: model.id, tools: shopify.createShopifyTools({ shop: SHOP, token: TOKEN, fetch }) }, "Note the order.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "shopify_add_order_note", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);

    const approvedModel = writeModel();
    const approved = await runAgent({ name: "Shop", model: approvedModel.id, tools: shopify.createShopifyTools({ shop: SHOP, token: TOKEN, fetch }) }, "Note the order.", {
      providers: [approvedModel], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: "gid://shopify/Order/77", note: "Packed" } });
    expect(requests).toHaveLength(1);
  });
});

describe("review fixes", () => {
  it("rejects a readOnly or includeCustomerContact that is not true or false, naming the option and echoing no value", () => {
    const { fetch } = fakeFetch();
    for (const key of ["readOnly", "includeCustomerContact"]) {
      for (const value of ["true", "false", 1, 0, null, {}, "secret-option-value"]) {
        let caught: unknown;
        try {
          shopify.createShopifyTools({ shop: SHOP, token: TOKEN, fetch, [key]: value } as unknown as ShopifyToolsOptions);
        } catch (error) {
          caught = error;
        }
        expect(caught, `${key}=${String(value)}`).toBeInstanceOf(TypeError);
        expect((caught as Error).message).toBe(`createShopifyTools: ${key} must be true or false.`);
        expect((caught as Error).message).not.toContain("secret-option-value");
      }
    }
    expect([...tools({ fetch, readOnly: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, includeCustomerContact: false }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
  });

  it("returns a long product description whole and marks one cut past 65,536 characters as descriptionTruncated", async () => {
    const long = "<p>" + "x".repeat(6000) + "</p>";
    const whole = fakeFetch(() => ({ json: { data: { product: { ...product(1), descriptionHtml: long } } } }));
    const read = await run(tools({ fetch: whole.fetch }), "shopify_get_product", { id: "1" }) as JsonObject;
    expect(read.descriptionHtml).toBe(long);
    expect(read.descriptionTruncated).toBe(false);

    const huge = "y".repeat(70_000);
    const cut = fakeFetch(() => ({ json: { data: { product: { ...product(1), descriptionHtml: huge } } } }));
    const marked = await run(tools({ fetch: cut.fetch }), "shopify_get_product", { id: "1" }) as JsonObject;
    expect((marked.descriptionHtml as string).length).toBe(65_536);
    expect(marked.descriptionTruncated).toBe(true);
  });

  it("marks variants and line items truncated when Shopify reports more than it returned", async () => {
    const variant = (n: number) => ({ id: `gid://shopify/ProductVariant/${n}`, title: `V${n}`, sku: `S${n}`, price: "1.00", inventoryQuantity: n, inventoryItem: { id: `gid://shopify/InventoryItem/${n}` } });
    const more = fakeFetch(() => ({ json: { data: { product: { ...product(1), variants: { nodes: [variant(1)], pageInfo: { hasNextPage: true } } } } } }));
    const map = tools({ fetch: more.fetch });
    expect(await run(map, "shopify_get_product", { id: "1" })).toMatchObject({ variantsTruncated: true });
    expect(more.requests[0]!.body.query).toContain("pageInfo { hasNextPage }");
    const all = fakeFetch(() => ({ json: { data: { product: { ...product(1), variants: { nodes: [variant(1)], pageInfo: { hasNextPage: false } } } } } }));
    expect(await run(tools({ fetch: all.fetch }), "shopify_get_product", { id: "1" })).toMatchObject({ variantsTruncated: false });

    const order = ORDER_REPLY.data.order;
    const many = fakeFetch(() => ({ json: { data: { order: { ...order, lineItems: { ...order.lineItems, pageInfo: { hasNextPage: true } } } } } }));
    expect(await run(tools({ fetch: many.fetch }), "shopify_get_order", { id: "77" })).toMatchObject({ lineItemsTruncated: true });
    expect(many.requests[0]!.body.query).toContain("pageInfo { hasNextPage }");
    const few = fakeFetch(() => ({ json: ORDER_REPLY }));
    expect(await run(tools({ fetch: few.fetch }), "shopify_get_order", { id: "77" })).toMatchObject({ lineItemsTruncated: false });
  });
});
