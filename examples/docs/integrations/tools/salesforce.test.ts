// The Salesforce agent: the model queries Accounts, asks to rename one, approveTool approves the update,
// and the PATCH reaches Salesforce with the token in its header. An update to another object is refused
// before any request leaves. Salesforce's answers are served by a stand-in fetch in its REST format; the
// model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./salesforce.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "fixture-salesforce-token";
const ENV = { SALESFORCE_INSTANCE_URL: "https://example.my.salesforce.com", SALESFORCE_ACCESS_TOKEN: FIXTURE_TOKEN };
const ACCOUNT_ID = "001000000000001AAA";

interface SalesforceCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** Answer requests to example.my.salesforce.com for the length of `run`; pass the rest on. */
async function withSalesforce<T>(run: () => Promise<T>): Promise<{ result: T; calls: SalesforceCall[] }> {
  const calls: SalesforceCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "example.my.salesforce.com") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: String(init?.body ?? "") });
    if (method === "PATCH") return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/query")) {
      return new Response(JSON.stringify({
        totalSize: 1, done: true,
        records: [{ attributes: { type: "Account", url: `/services/data/v62.0/sobjects/Account/${ACCOUNT_ID}` }, Id: ACCOUNT_ID, Name: "Acme Corp" }]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify([{ message: "no such resource", errorCode: "NOT_FOUND" }]), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(sobject: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "salesforce_query", arguments: { soql: "SELECT Id, Name FROM Account WHERE Name = 'Acme Corp'" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "salesforce_update_record", arguments: { sobject, id: ACCOUNT_ID, fields: { Name: "Acme Holdings" } } }] }),
    replyExchange(MODELS.openai, { id: "03", text: sobject === "Account" ? "Renamed Acme Corp to Acme Holdings." : "The update needs a person to approve it." })
  ];
}

test("the agent queries the account, and the approved update reaches Salesforce", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("Account") }, () => withSalesforce(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Renamed Acme Corp to Acme Holdings.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /services/data/v62.0/query", `PATCH /services/data/v62.0/sobjects/Account/${ACCOUNT_ID}`]);
  assert.equal(calls[0]!.url.searchParams.get("q"), "SELECT Id, Name FROM Account WHERE Name = 'Acme Corp'");
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(JSON.parse(calls[1]!.body), { Name: "Acme Holdings" });

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(found.records[0].Name, "Acme Corp");
  assert.deepEqual(found.records[0].attributes, { type: "Account" }, "the record's url attribute is not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: salesforce_update_record (high) yes",
    "salesforce_query: ok",
    "salesforce_update_record: ok",
    "answer: Renamed Acme Corp to Acme Holdings."
  ]);
});

test("an update to another object is refused and never reaches Salesforce", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("Contact") }, () => withSalesforce(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: salesforce_update_record (high) no",
    "salesforce_query: ok",
    "salesforce_update_record: refused"
  ]);
});

test("the model is offered the Salesforce tools, delete included behind approval", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("Account") }, () => withSalesforce(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("salesforce_"));
  assert.equal(names.length, 8);
  assert.ok(names.includes("salesforce_delete_record"));
});

test("without the instance URL and token the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set SALESFORCE_INSTANCE_URL/);
});
