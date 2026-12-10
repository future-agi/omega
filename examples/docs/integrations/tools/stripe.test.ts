// The Stripe agent: the model reads the payment intent, asks for a $25 refund, approveTool approves
// it, and the refund reaches Stripe with the key in its header and an idempotency key. A larger
// refund is refused before any request leaves. Stripe's answers are served by a stand-in fetch in
// Stripe's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./stripe.ts";

// A plainly fake Stripe key for the fixture; the tools only pass it through.
const FIXTURE_KEY = "stripe-fixture-not-a-key";
const ENV = { STRIPE_SECRET_KEY: FIXTURE_KEY };
const INTENT = "pi_3PqR8s";

interface StripeCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: URLSearchParams;
}

const STRIPE_REPLIES: Record<string, unknown> = {
  [`GET /v1/payment_intents/${INTENT}`]: {
    id: INTENT, object: "payment_intent", amount: 5000, amount_received: 5000, currency: "usd", status: "succeeded",
    customer: "cus_Q1", latest_charge: "ch_3PqR8s", client_secret: `${INTENT}_secret_abc`
  },
  "POST /v1/refunds": {
    id: "re_3PqR9t", object: "refund", amount: 2500, currency: "usd", status: "succeeded",
    payment_intent: INTENT, charge: "ch_3PqR8s", reason: "duplicate"
  }
};

/** Answer requests to api.stripe.com from STRIPE_REPLIES for the length of `run`; pass the rest on. */
async function withStripe<T>(run: () => Promise<T>): Promise<{ result: T; calls: StripeCall[] }> {
  const calls: StripeCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.stripe.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: new URLSearchParams(String(init?.body ?? "")) });
    const reply = STRIPE_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ error: { type: "invalid_request_error", code: "resource_missing" } }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(refundCents: number) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "stripe_get_payment_intent", arguments: { paymentIntentId: INTENT } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "stripe_create_refund", arguments: { paymentIntentId: INTENT, amount: refundCents, reason: "duplicate" } }] }),
    replyExchange(MODELS.openai, { id: "03", text: refundCents <= 5000 ? "Refunded $25.00 of pi_3PqR8s as re_3PqR9t." : "The refund needs a person to approve it." })
  ];
}

test("the agent reads the payment, and the approved $25 refund reaches Stripe", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(2500) }, () => withStripe(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Refunded $25.00 of pi_3PqR8s as re_3PqR9t.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET /v1/payment_intents/${INTENT}`, "POST /v1/refunds"]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_KEY}`);
  assert.match(calls[0]!.headers["Stripe-Version"]!, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(Object.fromEntries(calls[1]!.body), { payment_intent: INTENT, amount: "2500", reason: "duplicate" });
  assert.match(calls[1]!.headers["Idempotency-Key"]!, /^[0-9a-f-]{36}$/);

  const intent = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(intent.amountReceived, 5000);
  assert.equal(intent.clientSecret, undefined, "the client secret is not shown to the model");
  const refund = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(refund.id, "re_3PqR9t");
  assert.equal(refund.idempotencyKey, calls[1]!.headers["Idempotency-Key"]);
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_KEY), "the key never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: stripe_create_refund (critical) yes",
    "stripe_get_payment_intent: ok",
    "stripe_create_refund: ok",
    "answer: Refunded $25.00 of pi_3PqR8s as re_3PqR9t."
  ]);
});

test("a refund over the limit is refused and never reaches Stripe", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns(8000) }, () => withStripe(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: stripe_create_refund (critical) no",
    "stripe_get_payment_intent: ok",
    "stripe_create_refund: refused"
  ]);
});

test("the model is offered every Stripe tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(2500) }, () => withStripe(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("stripe_")).length, 15);
});

test("without STRIPE_SECRET_KEY the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set STRIPE_SECRET_KEY/);
});
