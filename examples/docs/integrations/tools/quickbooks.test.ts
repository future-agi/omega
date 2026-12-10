// The QuickBooks agent: the model finds Sonnenschein's unpaid invoices, asks to send a reminder for
// invoice 130, approveTool approves it, and the send reaches QuickBooks Online with the token in its
// header. A send for any other invoice is refused before any request leaves. QuickBooks' answers are
// served by a stand-in fetch in its own response format; the model's turns are replayed in OpenAI's
// wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./quickbooks.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const FIXTURE_TOKEN = "quickbooks-fixture-token";
const REALM = "9341450000";
const ENV = { QUICKBOOKS_ACCESS_TOKEN: FIXTURE_TOKEN, QUICKBOOKS_REALM_ID: REALM };

interface QuickBooksCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
}

const INVOICES = {
  QueryResponse: {
    Invoice: [
      { Id: "130", SyncToken: "2", DocNumber: "1037", TxnDate: "2026-09-01", DueDate: "2026-10-01", TotalAmt: 362.07, Balance: 362.07, CustomerRef: { value: "24", name: "Sonnenschein Family Store" }, MetaData: { CreateTime: "2026-09-01" } },
      { Id: "131", SyncToken: "0", DocNumber: "1038", TxnDate: "2026-10-05", DueDate: "2026-11-05", TotalAmt: 90, Balance: 90, CustomerRef: { value: "24", name: "Sonnenschein Family Store" } }
    ]
  }
};

const SENT = { Invoice: { Id: "130", SyncToken: "3", DocNumber: "1037", TotalAmt: 362.07, Balance: 362.07, EmailStatus: "EmailSent", BillEmail: { Address: "sonnen@example.com" } } };

/** Answer requests to the QuickBooks sandbox from the fixtures above for the length of `run`; pass the rest on. */
async function withQuickBooks<T>(run: () => Promise<T>): Promise<{ result: T; calls: QuickBooksCall[] }> {
  const calls: QuickBooksCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "sandbox-quickbooks.api.intuit.com") return previous(input, init);
    calls.push({ method: init?.method ?? "GET", url, headers: { ...(init?.headers as Record<string, string>) } });
    const reply = url.pathname.endsWith("/query") ? INVOICES : url.pathname.endsWith("/invoice/130/send") ? SENT : undefined;
    return reply === undefined
      ? new Response(JSON.stringify({ Fault: { Error: [{ code: "610" }], type: "ValidationFault" } }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(sendId: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "quickbooks_find_invoices", arguments: { unpaidOnly: true } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "quickbooks_send_invoice", arguments: { invoiceId: sendId } }] }),
    replyExchange(MODELS.openai, { id: "03", text: sendId === "130" ? "Sent a reminder for invoice 1037." : "A person needs to approve that reminder." })
  ];
}

test("the agent finds the unpaid invoices, and the approved reminder reaches QuickBooks Online", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("130") }, () => withQuickBooks(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Sent a reminder for invoice 1037.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET /v3/company/${REALM}/query`, `POST /v3/company/${REALM}/invoice/130/send`]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.match(calls[0]!.url.searchParams.get("query")!, /^SELECT \* FROM Invoice WHERE Balance > '0' STARTPOSITION 1 MAXRESULTS 25$/);
  assert.ok(!calls.some((c) => c.url.href.includes(FIXTURE_TOKEN)), "the token is only in a header");

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(found.invoices[0].syncVersion, "2");
  assert.equal(found.invoices[0].MetaData, undefined, "vendor metadata is not shown to the model");
  const sent = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(sent.emailStatus, "EmailSent");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: quickbooks_send_invoice (critical) yes",
    "quickbooks_find_invoices: ok",
    "quickbooks_send_invoice: ok",
    "answer: Sent a reminder for invoice 1037."
  ]);
});

test("a reminder for another invoice is refused and never reaches QuickBooks Online", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("131") }, () => withQuickBooks(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: quickbooks_send_invoice (critical) no",
    "quickbooks_find_invoices: ok",
    "quickbooks_send_invoice: refused"
  ]);
});

test("the model is offered the read and write tools, and not the void tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("130") }, () => withQuickBooks(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("quickbooks_"));
  assert.equal(names.length, 7);
  assert.ok(!names.includes("quickbooks_void_invoice"));
});

test("without the token and company id the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set QUICKBOOKS_ACCESS_TOKEN/);
});
