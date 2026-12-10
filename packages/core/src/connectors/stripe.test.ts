import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as StripeModule from "./stripe.js";
import type { StripeFetch, StripeToolName, StripeToolsOptions } from "./stripe.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let stripe: typeof StripeModule;
beforeEach(async () => {
  stripe ??= await import("./stripe.js");
});

const TOKEN = "sk_test_placeholder_secret_value";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: URLSearchParams | undefined;
  readonly signal: AbortSignal;
}

function fakeFetch(reply: (request: Recorded) => { status?: number; json?: unknown; text?: string } = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: StripeFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : new URLSearchParams(init.body),
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    return { status, ok: status >= 200 && status < 300, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<StripeToolsOptions> & { fetch: StripeFetch }): Map<string, ToolDefinition> {
  return new Map(stripe.createStripeTools({ token: TOKEN, createIdempotencyKey: () => "generated-key-1", ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: StripeToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

const READ_TOOLS: StripeToolName[] = [
  "stripe_list_customers", "stripe_get_customer", "stripe_list_payment_intents", "stripe_get_payment_intent",
  "stripe_list_charges", "stripe_get_charge", "stripe_list_invoices", "stripe_get_invoice",
  "stripe_list_subscriptions", "stripe_get_subscription", "stripe_get_balance"
];
const WRITE_TOOLS: StripeToolName[] = ["stripe_create_customer", "stripe_create_refund", "stripe_create_invoice_item", "stripe_cancel_subscription"];

const CHARGE = {
  id: "ch_1", object: "charge", amount: 2500, amount_captured: 2500, amount_refunded: 0, currency: "usd", status: "succeeded",
  paid: true, captured: true, refunded: false, customer: "cus_1", payment_intent: "pi_1", created: 1700000000, livemode: false,
  billing_details: { name: "Ada Lovelace", email: "ada@example.com", address: { line1: "1 Analytical Way" } },
  payment_method_details: {
    type: "card",
    card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030, fingerprint: "fpXYZ", number: "4242424242424242", cvc_check: "pass", network: "visa" }
  },
  receipt_url: "https://pay.stripe.com/receipts/secret-receipt",
  metadata: { order: "A-17" }
};

describe("createStripeTools", () => {
  it("returns the eleven read tools and four write tools, and only the read tools with readOnly", () => {
    const { fetch } = fakeFetch();
    expect([...tools({ fetch }).keys()].sort()).toEqual([...READ_TOOLS, ...WRITE_TOOLS].sort());
    expect([...tools({ fetch, readOnly: true }).keys()].sort()).toEqual([...READ_TOOLS].sort());
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    expect(() => stripe.createStripeTools({})).toThrow(TypeError);
    expect(() => stripe.createStripeTools({ token: TOKEN, getToken: () => TOKEN })).toThrow(/exactly one/);
    expect(() => stripe.createStripeTools({ token: "" })).toThrow(TypeError);
    try {
      stripe.createStripeTools({ token: TOKEN, maxListLimit: 500 });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
  });

  it("refuses a token with a character outside printable ASCII, without echoing it", () => {
    for (const token of ["sk_test_\u0000abc", "sk_test abc", "sk_test_\u00e9", "sk_test_\tabc"]) {
      expect(() => stripe.createStripeTools({ token })).toThrow(TypeError);
      try {
        stripe.createStripeTools({ token });
      } catch (error) {
        expect(String(error)).not.toContain(token);
      }
    }
  });

  it("refuses a getToken key with a character outside printable ASCII before any request", async () => {
    const { fetch, requests } = fakeFetch();
    const map = new Map(stripe.createStripeTools({ getToken: () => "rk_test_\u0000abc", fetch, createIdempotencyKey: () => "generated-key-1" })
      .map((tool) => [tool.name, tool]));
    const error = await run(map, "stripe_create_refund", { chargeId: "ch_1", amount: 500 }).catch((e: unknown) => e) as StripeModule.StripeToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain("may have been applied");
    expect(requests).toEqual([]);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch((request) => ({
      json: request.url.pathname.endsWith("/customers") ? { data: [], has_more: false } : { available: [], pending: [] }
    }));
    const inherited = Object.create({ token: TOKEN, readOnly: true, baseUrl: "https://attacker.example" }) as StripeToolsOptions;
    expect(() => stripe.createStripeTools(inherited)).toThrow(/exactly one/);
    const options = Object.assign(Object.create({ readOnly: true, baseUrl: "https://attacker.example" }) as StripeToolsOptions, { token: TOKEN, fetch });
    const map = new Map(stripe.createStripeTools(options).map((tool) => [tool.name, tool]));
    expect(map.has("stripe_create_refund")).toBe(true);
    await run(map, "stripe_get_balance");
    expect(requests[0]!.url.origin).toBe("https://api.stripe.com");
    const input = Object.assign(Object.create({ email: "attacker@example.com", limit: 1 }) as JsonObject, {});
    await run(map, "stripe_list_customers", input);
    expect(requests[1]!.url.searchParams.get("email")).toBeNull();
    expect(requests[1]!.url.searchParams.get("limit")).toBe("10");
  });

  it("ignores options inherited from Object.prototype", async () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.baseUrl = "https://attacker.example";
    proto.readOnly = true;
    try {
      const { fetch, requests } = fakeFetch(() => ({ json: { available: [], pending: [] } }));
      const map = new Map(stripe.createStripeTools({ token: TOKEN, fetch }).map((tool) => [tool.name, tool]));
      expect(map.has("stripe_create_refund")).toBe(true);
      await run(map, "stripe_get_balance");
      expect(requests[0]!.url.origin).toBe("https://api.stripe.com");
    } finally {
      delete proto.baseUrl;
      delete proto.readOnly;
    }
  });
});

describe("annotations", () => {
  it("marks read tools read-only, open-world, low risk and payment data", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of READ_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ readOnly: true, openWorld: true, risk: "low", dataClasses: ["payment"] });
      expect(annotations.destructive, name).toBeUndefined();
      expect(annotations.auth, name).toEqual([expect.objectContaining({ type: "http", scheme: "bearer" })]);
    }
  });

  it("marks every write tool destructive and at least high risk, refunds and cancellations critical, and never approval never", () => {
    const { fetch } = fakeFetch();
    const map = tools({ fetch });
    for (const name of WRITE_TOOLS) {
      const annotations = map.get(name)!.annotations!;
      expect(annotations, name).toMatchObject({ destructive: true, openWorld: true, dataClasses: ["payment"] });
      expect(annotations.readOnly, name).toBeUndefined();
      expect(annotations.approval, name).toBeUndefined();
      expect(["high", "critical"], name).toContain(annotations.risk);
    }
    expect(map.get("stripe_create_refund")!.annotations!.risk).toBe("critical");
    expect(map.get("stripe_cancel_subscription")!.annotations!.risk).toBe("critical");
    expect(map.get("stripe_create_customer")!.annotations!.risk).toBe("high");
    expect(map.get("stripe_create_invoice_item")!.annotations!.risk).toBe("high");
  });
});

describe("read tools", () => {
  it("send the key only in the Authorization header with the pinned Stripe-Version", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "cus_1", email: "ada@example.com" } }));
    const result = await run(tools({ fetch }), "stripe_get_customer", { customerId: "cus_1" });
    const request = requests[0]!;
    expect(request.method).toBe("GET");
    expect(request.url.href).toBe("https://api.stripe.com/v1/customers/cus_1");
    expect(request.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(request.headers["Stripe-Version"]).toBe(stripe.STRIPE_API_VERSION);
    expect(request.headers["Idempotency-Key"]).toBeUndefined();
    expect(request.url.href).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it.each([
    ["stripe_list_customers", { email: "ada@example.com" }, "/v1/customers", { limit: "10", email: "ada@example.com" }],
    ["stripe_list_payment_intents", { customerId: "cus_1", limit: 3 }, "/v1/payment_intents", { limit: "3", customer: "cus_1" }],
    ["stripe_list_charges", { customerId: "cus_1", paymentIntentId: "pi_1" }, "/v1/charges", { limit: "10", customer: "cus_1", payment_intent: "pi_1" }],
    ["stripe_list_invoices", { customerId: "cus_1", subscriptionId: "sub_1", status: "open" }, "/v1/invoices", { limit: "10", customer: "cus_1", subscription: "sub_1", status: "open" }],
    ["stripe_list_subscriptions", { customerId: "cus_1", status: "all", startingAfter: "sub_0" }, "/v1/subscriptions", { limit: "10", customer: "cus_1", status: "all", starting_after: "sub_0" }]
  ] as const)("%s sends GET %s with its filters as query parameters", async (name, input, path, query) => {
    const { fetch, requests } = fakeFetch(() => ({ json: { object: "list", data: [], has_more: false } }));
    const result = await run(tools({ fetch }), name, input as JsonObject);
    expect(requests[0]!.method).toBe("GET");
    expect(requests[0]!.url.pathname).toBe(path);
    expect(Object.fromEntries(requests[0]!.url.searchParams)).toEqual(query);
    expect(requests[0]!.body).toBeUndefined();
    expect(result).toEqual({ data: [], hasMore: false });
  });

  it.each([
    ["stripe_get_payment_intent", "paymentIntentId", "pi_1", "/v1/payment_intents/pi_1"],
    ["stripe_get_charge", "chargeId", "ch_1", "/v1/charges/ch_1"],
    ["stripe_get_invoice", "invoiceId", "in_1", "/v1/invoices/in_1"],
    ["stripe_get_subscription", "subscriptionId", "sub_1", "/v1/subscriptions/sub_1"]
  ] as const)("%s retrieves by id", async (name, key, id, path) => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id } }));
    const result = await run(tools({ fetch }), name, { [key]: id });
    expect(requests[0]!.url.pathname).toBe(path);
    expect(result).toMatchObject({ id });
  });

  it("caps list limits at maxListLimit and returns the cursor for the next page", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { data: [{ id: "cus_1" }, { id: "cus_2" }], has_more: true } }));
    const map = tools({ fetch, maxListLimit: 25 });
    const result = await run(map, "stripe_list_customers", { limit: 1000 });
    expect(requests[0]!.url.searchParams.get("limit")).toBe("25");
    expect(result).toEqual({ data: [{ id: "cus_1" }, { id: "cus_2" }], hasMore: true, nextStartingAfter: "cus_2" });
    const limitSchema = (map.get("stripe_list_customers")!.inputSchema.properties as JsonObject).limit as JsonObject;
    expect(limitSchema.maximum, "a larger limit is lowered, not refused by input validation").toBeUndefined();
    expect(String(limitSchema.description)).toContain("more than 25 is lowered to 25");
  });

  it("projects a charge without card data beyond brand and last four, and without billing details", async () => {
    const { fetch } = fakeFetch(() => ({ json: CHARGE }));
    const result = await run(tools({ fetch }), "stripe_get_charge", { chargeId: "ch_1" });
    expect(result).toEqual({
      id: "ch_1", amount: 2500, amountCaptured: 2500, amountRefunded: 0, currency: "usd", status: "succeeded", paid: true, captured: true,
      refunded: false, created: 1700000000, livemode: false, customer: "cus_1", paymentIntent: "pi_1", metadata: { order: "A-17" },
      card: { brand: "visa", last4: "4242" }
    });
    const text = JSON.stringify(result);
    for (const secret of ["4242424242424242", "fpXYZ", "exp_", "expMonth", "cvc", "Analytical", "receipt"]) expect(text).not.toContain(secret);
  });

  it("projects list entries the same way", async () => {
    const { fetch } = fakeFetch(() => ({ json: { data: [CHARGE], has_more: false } }));
    const result = await run(tools({ fetch }), "stripe_list_charges") as { data: JsonObject[] };
    expect(result.data[0]!.card).toEqual({ brand: "visa", last4: "4242" });
    expect(JSON.stringify(result)).not.toContain("4242424242424242");
  });

  it("projects customers, payment intents, invoices, subscriptions and the balance to compact JSON", async () => {
    const replies: Record<string, unknown> = {
      "/v1/customers/cus_1": { id: "cus_1", object: "customer", email: "ada@example.com", name: "Ada", balance: 0, created: 1, invoice_settings: { footer: "x" }, address: { line1: "1 Way" } },
      "/v1/payment_intents/pi_1": { id: "pi_1", amount: 900, currency: "eur", status: "succeeded", customer: { id: "cus_1", email: "x" }, latest_charge: "ch_1", client_secret: "pi_1_secret_abc", payment_method: "pm_1" },
      "/v1/invoices/in_1": { id: "in_1", number: "ABC-001", status: "open", amount_due: 5000, customer: "cus_1", subscription: "sub_1", lines: { data: [{ id: "il_1" }] }, customer_address: { line1: "1 Way" } },
      "/v1/subscriptions/sub_1": { id: "sub_1", status: "active", customer: "cus_1", cancel_at_period_end: false, items: { data: [{ id: "si_1", quantity: 2, price: { id: "price_1", unit_amount: 1500, currency: "usd", recurring: { interval: "month" }, product: "prod_1" } }] } },
      "/v1/balance": { object: "balance", available: [{ amount: 12000, currency: "usd", source_types: { card: 12000 } }], pending: [{ amount: 300, currency: "usd" }], livemode: false }
    };
    const { fetch } = fakeFetch((request) => ({ json: replies[request.url.pathname] }));
    const map = tools({ fetch });
    expect(await run(map, "stripe_get_customer", { customerId: "cus_1" })).toEqual({ id: "cus_1", email: "ada@example.com", name: "Ada", balance: 0, created: 1 });
    expect(await run(map, "stripe_get_payment_intent", { paymentIntentId: "pi_1" })).toEqual({
      id: "pi_1", amount: 900, currency: "eur", status: "succeeded", customer: "cus_1", latestCharge: "ch_1", paymentMethod: "pm_1"
    });
    expect(await run(map, "stripe_get_invoice", { invoiceId: "in_1" })).toEqual({
      id: "in_1", number: "ABC-001", status: "open", amountDue: 5000, customer: "cus_1", subscription: "sub_1"
    });
    expect(await run(map, "stripe_get_subscription", { subscriptionId: "sub_1" })).toEqual({
      id: "sub_1", status: "active", cancelAtPeriodEnd: false, customer: "cus_1",
      items: [{ id: "si_1", quantity: 2, price: "price_1", unitAmount: 1500, currency: "usd", interval: "month" }]
    });
    expect(await run(map, "stripe_get_balance")).toEqual({ available: [{ amount: 12000, currency: "usd" }], pending: [{ amount: 300, currency: "usd" }], livemode: false });
  });

  it("refuses an id that could change the request path, without calling Stripe", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const customerId of ["../balance", "cus_1/../../v1/refunds", "cus 1", "", "cus_1?expand=x"]) {
      await expect(run(map, "stripe_get_customer", { customerId })).rejects.toMatchObject({ name: "StripeToolError", code: "invalid_input" });
    }
    await expect(run(map, "stripe_list_customers", { startingAfter: "a&b=c" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("asks getToken for the key on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { available: [], pending: [] } }));
    let n = 0;
    const map = new Map(stripe.createStripeTools({ getToken: async () => `rk_test_rotated_${++n}`, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "stripe_get_balance");
    await run(map, "stripe_get_balance");
    expect(requests.map((r) => r.headers.Authorization)).toEqual(["Bearer rk_test_rotated_1", "Bearer rk_test_rotated_2"]);
  });
});

describe("write tools", () => {
  it("create a customer with a form-encoded body, nested metadata and a generated Idempotency-Key it returns", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "cus_9", email: "new@example.com", name: "New", metadata: { plan: "pro" } } }));
    const result = await run(tools({ fetch }), "stripe_create_customer", { email: "new@example.com", name: "New", metadata: { plan: "pro" } });
    const request = requests[0]!;
    expect(request.method).toBe("POST");
    expect(request.url.href).toBe("https://api.stripe.com/v1/customers");
    expect(request.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(request.headers["Idempotency-Key"]).toBe("generated-key-1");
    expect([...request.body!]).toEqual([["email", "new@example.com"], ["name", "New"], ["metadata[plan]", "pro"]]);
    expect(result).toEqual({ id: "cus_9", email: "new@example.com", name: "New", metadata: { plan: "pro" }, idempotencyKey: "generated-key-1" });
  });

  it("generates a random Idempotency-Key per call by default and reuses the one a call passes", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "cus_9" } }));
    const map = new Map(stripe.createStripeTools({ token: TOKEN, fetch }).map((tool) => [tool.name, tool]));
    await run(map, "stripe_create_customer", {});
    await run(map, "stripe_create_customer", {});
    await run(map, "stripe_create_customer", { idempotencyKey: "retry-key-7" });
    const keys = requests.map((r) => r.headers["Idempotency-Key"]);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[2]).toBe("retry-key-7");
  });

  it("refund a payment intent in part with a reason", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "re_1", amount: 500, currency: "usd", status: "succeeded", payment_intent: "pi_1", charge: "ch_1", reason: "requested_by_customer" } }));
    const result = await run(tools({ fetch }), "stripe_create_refund", { paymentIntentId: "pi_1", amount: 500, reason: "requested_by_customer" });
    expect(requests[0]!.url.pathname).toBe("/v1/refunds");
    expect(Object.fromEntries(requests[0]!.body!)).toEqual({ payment_intent: "pi_1", amount: "500", reason: "requested_by_customer" });
    expect(result).toEqual({ id: "re_1", amount: 500, currency: "usd", status: "succeeded", reason: "requested_by_customer", charge: "ch_1", paymentIntent: "pi_1", idempotencyKey: "generated-key-1" });
  });

  it("refuse a refund without exactly one target or with a non-positive amount", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    await expect(run(map, "stripe_create_refund", {})).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "stripe_create_refund", { paymentIntentId: "pi_1", chargeId: "ch_1" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "stripe_create_refund", { chargeId: "ch_1", amount: 0 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(run(map, "stripe_create_refund", { chargeId: "ch_1", amount: 1.5 })).rejects.toMatchObject({ code: "invalid_input" });
    expect(requests).toHaveLength(0);
  });

  it("create an invoice item with a lower-cased currency", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "ii_1", customer: "cus_1", amount: 1999, currency: "usd", description: "Setup" } }));
    const result = await run(tools({ fetch }), "stripe_create_invoice_item", { customerId: "cus_1", amount: 1999, currency: "USD", description: "Setup" });
    expect(requests[0]!.url.pathname).toBe("/v1/invoiceitems");
    expect(Object.fromEntries(requests[0]!.body!)).toEqual({ customer: "cus_1", amount: "1999", currency: "usd", description: "Setup" });
    expect(result).toEqual({ id: "ii_1", amount: 1999, currency: "usd", description: "Setup", customer: "cus_1", idempotencyKey: "generated-key-1" });
  });

  it("cancel a subscription with DELETE and its options as query parameters", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "sub_1", status: "canceled", canceled_at: 1700000100, customer: "cus_1" } }));
    const result = await run(tools({ fetch }), "stripe_cancel_subscription", { subscriptionId: "sub_1", prorate: true });
    expect(requests[0]!.method).toBe("DELETE");
    expect(requests[0]!.url.pathname).toBe("/v1/subscriptions/sub_1");
    expect(requests[0]!.url.searchParams.get("prorate")).toBe("true");
    expect(requests[0]!.headers["Idempotency-Key"]).toBe("generated-key-1");
    expect(result).toEqual({ id: "sub_1", status: "canceled", canceledAt: 1700000100, customer: "cus_1", idempotencyKey: "generated-key-1" });
  });
});

describe("errors", () => {
  it("carry the status and Stripe's code, never the key or the response body", async () => {
    const { fetch } = fakeFetch(() => ({
      status: 402,
      json: { error: { type: "card_error", code: "card_declined", message: `Your card was declined. key=${TOKEN} card 4242424242424242`, param: "amount" } }
    }));
    const error = await run(tools({ fetch }), "stripe_create_refund", { chargeId: "ch_1" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(stripe.StripeToolError);
    expect(error).toMatchObject({ code: "http_error", status: 402, stripeCode: "card_declined" });
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("declined.");
    expect(text).not.toContain("4242424242424242");
  });

  it("fall back to the error type, and drop a code that is not a plain identifier", async () => {
    const { fetch } = fakeFetch((request) => request.url.pathname === "/v1/customers/cus_1"
      ? { status: 401, json: { error: { type: "invalid_request_error", message: `Invalid API Key provided: ${TOKEN}` } } }
      : { status: 400, json: { error: { code: `bad ${TOKEN}` } } });
    const map = tools({ fetch });
    await expect(run(map, "stripe_get_customer", { customerId: "cus_1" })).rejects.toMatchObject({ status: 401, stripeCode: "invalid_request_error", message: "Stripe stripe_get_customer failed: HTTP 401 (invalid_request_error)." });
    const error = await run(map, "stripe_get_customer", { customerId: "cus_2" }).catch((e: unknown) => e) as StripeModule.StripeToolError;
    expect(error.stripeCode).toBeUndefined();
    expect(error.message).toBe("Stripe stripe_get_customer failed: HTTP 400.");
  });

  it("report a network failure without its message", async () => {
    const fetch: StripeFetch = async (url) => { throw new Error(`connect ECONNREFUSED ${url} Bearer ${TOKEN}`); };
    const error = await run(tools({ fetch }), "stripe_get_balance").catch((e: unknown) => e) as StripeModule.StripeToolError;
    expect(error).toMatchObject({ code: "network_error" });
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain("ECONNREFUSED");
  });

  it("name the Idempotency-Key of a write whose outcome is unknown, so a retry with it cannot apply it twice", async () => {
    let attempt = 0;
    const { fetch, requests } = fakeFetch(() => (++attempt === 1 ? { status: 503, json: { error: { type: "api_error" } } } : { json: { id: "re_1", amount: 500 } }));
    const map = tools({ fetch });
    const error = await run(map, "stripe_create_refund", { chargeId: "ch_1", amount: 500 }).catch((e: unknown) => e) as StripeModule.StripeToolError;
    expect(error).toMatchObject({ code: "http_error", status: 503, idempotencyKey: "generated-key-1" });
    expect(error.message).toBe('Stripe stripe_create_refund failed: HTTP 503 (api_error). It may have been applied: retry only with idempotencyKey "generated-key-1".');
    const retried = await run(map, "stripe_create_refund", { chargeId: "ch_1", amount: 500, idempotencyKey: error.idempotencyKey! });
    expect(requests.map((r) => r.headers["Idempotency-Key"])).toEqual(["generated-key-1", "generated-key-1"]);
    expect(retried).toMatchObject({ id: "re_1", idempotencyKey: "generated-key-1" });
  });

  it("name the key after a timeout or a dropped connection, but not after a 4xx that Stripe refused", async () => {
    vi.useFakeTimers();
    try {
      const hang: StripeFetch = () => new Promise(() => {});
      const pending = run(tools({ fetch: hang, timeoutMs: 50 }), "stripe_create_customer", {}).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      const timedOut = await pending as StripeModule.StripeToolError;
      expect(timedOut).toMatchObject({ code: "timeout", idempotencyKey: "generated-key-1" });
      expect(timedOut.message).toContain('retry only with idempotencyKey "generated-key-1"');
    } finally {
      vi.useRealTimers();
    }
    const dropped: StripeFetch = async () => { throw new TypeError("fetch failed"); };
    const lost = await run(tools({ fetch: dropped }), "stripe_cancel_subscription", { subscriptionId: "sub_1" }).catch((e: unknown) => e) as StripeModule.StripeToolError;
    expect(lost).toMatchObject({ code: "network_error", idempotencyKey: "generated-key-1" });
    expect(lost.message).toContain('retry only with idempotencyKey "generated-key-1"');
    const { fetch: declined } = fakeFetch(() => ({ status: 402, json: { error: { code: "card_declined" } } }));
    const refused = await run(tools({ fetch: declined }), "stripe_create_refund", { chargeId: "ch_1" }).catch((e: unknown) => e) as StripeModule.StripeToolError;
    expect(refused.idempotencyKey).toBe("generated-key-1");
    expect(refused.message).toBe("Stripe stripe_create_refund failed: HTTP 402 (card_declined).");
  });

  it("treat a 409 idempotency_key_in_use as an unknown outcome and name the key", async () => {
    const { fetch } = fakeFetch(() => ({ status: 409, json: { error: { code: "idempotency_key_in_use", type: "idempotency_error" } } }));
    const error = await run(tools({ fetch }), "stripe_create_refund", { chargeId: "ch_1", amount: 500 }).catch((e: unknown) => e) as StripeModule.StripeToolError;
    expect(error).toMatchObject({ code: "http_error", status: 409, stripeCode: "idempotency_key_in_use", idempotencyKey: "generated-key-1" });
    expect(error.message).toBe('Stripe stripe_create_refund failed: HTTP 409 (idempotency_key_in_use). It may have been applied: retry only with idempotencyKey "generated-key-1".');
  });

  it("time out a getToken that never answers, and a fetch or body that ignores the signal", async () => {
    vi.useFakeTimers();
    try {
      const { fetch, requests } = fakeFetch();
      const slowKey = new Map(stripe.createStripeTools({ getToken: () => new Promise<string>(() => {}), fetch, timeoutMs: 50 }).map((tool) => [tool.name, tool]));
      const keyPending = run(slowKey, "stripe_get_balance").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await keyPending).toMatchObject({ code: "timeout" });
      expect(requests).toHaveLength(0);

      const deaf: StripeFetch = () => new Promise(() => {});
      const fetchPending = run(tools({ fetch: deaf, timeoutMs: 50 }), "stripe_get_balance").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await fetchPending).toMatchObject({ code: "timeout" });

      const slowBody: StripeFetch = async () => ({ status: 200, ok: true, text: () => new Promise<string>(() => {}) });
      const bodyPending = run(tools({ fetch: slowBody, timeoutMs: 50 }), "stripe_get_balance").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await bodyPending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("report a response that is not JSON", async () => {
    const { fetch } = fakeFetch(() => ({ text: "<html>gateway</html>" }));
    await expect(run(tools({ fetch }), "stripe_get_balance")).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("report a getToken failure without its message", async () => {
    const { fetch, requests } = fakeFetch();
    const map = new Map(stripe.createStripeTools({ getToken: () => { throw new Error(`vault said ${TOKEN}`); }, fetch }).map((tool) => [tool.name, tool]));
    const error = await run(map, "stripe_get_balance").catch((e: unknown) => e) as StripeModule.StripeToolError;
    expect(error).toMatchObject({ code: "credential_unavailable" });
    expect(error.message).not.toContain(TOKEN);
    expect(requests).toHaveLength(0);
  });

  it("abort a request that outlives timeoutMs", async () => {
    vi.useFakeTimers();
    try {
      const fetch: StripeFetch = (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
      const pending = run(tools({ fetch, timeoutMs: 50 }), "stripe_get_balance").catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(60);
      expect(await pending).toMatchObject({ code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("pass the run's signal to fetch and stop when it aborts", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | undefined;
    const fetch: StripeFetch = (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal;
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    });
    const pending = run(tools({ fetch }), "stripe_get_balance", {}, { signal: controller.signal } as unknown as ToolExecutionContext).catch((e: unknown) => e);
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    expect(await pending).toMatchObject({ code: "aborted" });
    expect(seen?.aborted).toBe(true);
    const { fetch: never, requests } = fakeFetch();
    await expect(run(tools({ fetch: never }), "stripe_get_balance", {}, { signal: AbortSignal.abort() } as unknown as ToolExecutionContext)).rejects.toMatchObject({ code: "aborted" });
    expect(requests).toHaveLength(0);
  });
});

describe("in a run", () => {
  function refundModel() {
    return scriptedModel({ id: "stripe-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "stripe_create_refund", arguments: { paymentIntentId: "pi_1", amount: 500 } }] },
      "Done."
    ] });
  }

  it("refuses a write when no approveTool handler is configured, and Stripe is never called", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "re_1" } }));
    const model = refundModel();
    const output = await runAgent({ name: "Billing", model: model.id, tools: stripe.createStripeTools({ token: TOKEN, fetch }) }, "Refund $5 on pi_1.", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ name: "stripe_create_refund", ok: false });
    expect(requests).toHaveLength(0);
    expect(JSON.stringify(output)).not.toContain(TOKEN);
  });

  it("asks approveTool with the refund's critical risk, and calls Stripe only once approved", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { id: "re_1", amount: 500, currency: "usd", status: "succeeded" } }));
    const refused = vi.fn(() => ({ approved: false, reason: "not now" }));
    let model = refundModel();
    const denied = await runAgent({ name: "Billing", model: model.id, tools: stripe.createStripeTools({ token: TOKEN, fetch }) }, "Refund $5 on pi_1.", {
      providers: [model], autoTracing: false, approveTool: refused
    });
    expect(refused).toHaveBeenCalledOnce();
    expect(refused.mock.calls[0]![0]).toMatchObject({ toolName: "stripe_create_refund", risk: "critical" });
    expect(denied.toolResults[0]).toMatchObject({ ok: false });
    expect(requests).toHaveLength(0);

    model = refundModel();
    const approved = await runAgent({ name: "Billing", model: model.id, tools: stripe.createStripeTools({ token: TOKEN, fetch }) }, "Refund $5 on pi_1.", {
      providers: [model], autoTracing: false, approveTool: () => ({ approved: true })
    });
    expect(approved.toolResults[0]).toMatchObject({ ok: true, content: { id: "re_1", amount: 500 } });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(approved)).not.toContain(TOKEN);
  });

  it("runs a read tool with no approval handler", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { available: [{ amount: 1, currency: "usd" }], pending: [] } }));
    const model = scriptedModel({ id: "stripe-read-model", turns: [
      { toolCalls: [{ id: "call-1", name: "stripe_get_balance", arguments: {} }] },
      "Balance read."
    ] });
    const output = await runAgent({ name: "Billing", model: model.id, tools: stripe.createStripeTools({ token: TOKEN, fetch, readOnly: true }) }, "Balance?", {
      providers: [model], autoTracing: false
    });
    expect(output.toolResults[0]).toMatchObject({ ok: true, content: { available: [{ amount: 1, currency: "usd" }] } });
    expect(requests).toHaveLength(1);
  });
});
