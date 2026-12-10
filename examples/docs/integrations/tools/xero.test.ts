// The Xero agent: the model lists the authorised invoices, asks to draft an invoice for a contact, approveTool
// approves it, and the draft reaches Xero with the token and the tenant id in headers. Any other write is refused
// before a request leaves. Xero's answers are served by a stand-in fetch in Xero's own response format; the
// model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./xero.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const FIXTURE_TOKEN = "xero-fixture-not-a-token";
const TENANT = "11111111-2222-3333-4444-555555555555";
const CONTACT = "bbbbbbbb-0000-0000-0000-000000000002";
const ENV = { XERO_TENANT_ID: TENANT, XERO_ACCESS_TOKEN: FIXTURE_TOKEN };

interface XeroCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const INVOICE = {
  InvoiceID: "aaaaaaaa-0000-0000-0000-000000000001", InvoiceNumber: "INV-0001", Type: "ACCREC", Status: "AUTHORISED",
  Contact: { ContactID: CONTACT, Name: "Ridgeway University", EmailAddress: "bursar@example.com" },
  DateString: "2026-10-01T00:00:00", DueDateString: "2026-10-15T00:00:00", Total: 120.5, AmountDue: 120.5, CurrencyCode: "NZD",
  Payments: [{ PaymentID: "p-1", Amount: 5 }]
};

/** Answer requests to api.xero.com from the fixtures below for the length of `run`; pass the rest on. */
async function withXero<T>(run: () => Promise<T>): Promise<{ result: T; calls: XeroCall[] }> {
  const calls: XeroCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.xero.com") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    if (method === "GET" && url.pathname === "/api.xro/2.0/Invoices") return json({ Invoices: [INVOICE] });
    if (method === "PUT" && url.pathname === "/api.xro/2.0/Invoices") return json({ Invoices: [{ ...INVOICE, InvoiceNumber: "INV-0002", Status: "DRAFT", Total: 50, AmountDue: 50 }] });
    return new Response(JSON.stringify({ Type: "NotFound" }), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

const LINE = { description: "Consulting, one hour", quantity: 1, unitAmount: 50 };

function turns(write: "xero_create_invoice" | "xero_create_contact") {
  const second = write === "xero_create_invoice"
    ? { id: "c2", name: write, arguments: { contactId: CONTACT, lineItems: [LINE] } }
    : { id: "c2", name: write, arguments: { name: "New Customer Ltd" } };
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "xero_find_invoices", arguments: { status: "AUTHORISED" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [second] }),
    replyExchange(MODELS.openai, { id: "03", text: write === "xero_create_invoice" ? "Drafted INV-0002." : "Creating a contact needs a person." })
  ];
}

test("the agent lists the authorised invoices, and the approved draft reaches Xero", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("xero_create_invoice") }, () => withXero(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Drafted INV-0002.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /api.xro/2.0/Invoices", "PUT /api.xro/2.0/Invoices"]);
  assert.equal(calls[0]!.url.searchParams.get("Statuses"), "AUTHORISED");
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.equal(calls[0]!.headers["xero-tenant-id"], TENANT);
  assert.deepEqual(calls[1]!.body, {
    Type: "ACCREC", Status: "DRAFT", Contact: { ContactID: CONTACT },
    LineItems: [{ Description: "Consulting, one hour", Quantity: 1, UnitAmount: 50 }]
  });

  const invoices = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(invoices.invoices[0].invoiceNumber, "INV-0001");
  assert.equal(invoices.invoices[0].Payments, undefined, "fields outside the projection are not shown to the model");
  assert.equal(invoices.truncated, false);
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: xero_create_invoice (high) yes",
    "xero_find_invoices: ok",
    "xero_create_invoice: ok",
    "answer: Drafted INV-0002."
  ]);
});

test("any other write is refused and never reaches Xero", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("xero_create_contact") }, () => withXero(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: xero_create_contact (high) no",
    "xero_find_invoices: ok",
    "xero_create_contact: refused"
  ]);
});

test("the model is offered the read tools and the two create tools, and no void tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("xero_create_invoice") }, () => withXero(() => main(ENV)));
  assert.deepEqual(requests[0]!.view.tools.filter((name) => name.startsWith("xero_")).sort(), [
    "xero_create_contact", "xero_create_invoice", "xero_find_contacts", "xero_find_invoices", "xero_get_invoice", "xero_list_accounts"
  ]);
});

test("without XERO_TENANT_ID and XERO_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set XERO_TENANT_ID/);
  await assert.rejects(main({ XERO_TENANT_ID: TENANT }), /Set XERO_TENANT_ID/);
});

test("the setup message names Xero's granular accounting.invoices scope, not the deprecated accounting.transactions", async () => {
  const error = await main({}).catch((e: unknown) => e);
  assert.ok(error instanceof Error);
  assert.ok(error.message.includes("accounting.invoices"));
  assert.ok(!error.message.includes("accounting.transactions"));
});

test("the example imports createXeroTools from the @omega/core package root, not a build path", () => {
  const source = readFileSync(new URL("./xero.ts", import.meta.url), "utf8");
  assert.ok(source.includes('import { createXeroTools, runAgent } from "@omega/core";'));
  assert.ok(!source.includes("/dist/"));
});
