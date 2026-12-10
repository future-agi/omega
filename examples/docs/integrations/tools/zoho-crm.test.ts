// The Zoho CRM agent: the model searches a lead by email, lists its notes, asks for a note, approveTool
// approves it, and the note reaches Zoho CRM with the token in the `Zoho-oauthtoken` header. A delete is
// refused before any request leaves. Zoho's answers are served by a stand-in fetch in Zoho's own response
// format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./zoho-crm.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "zoho-crm-fixture-not-a-token";
const ENV = { ZOHO_CRM_ACCESS_TOKEN: FIXTURE_TOKEN };
const LEAD = "3652397000000123456";

interface ZohoCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, unknown> = {
  "GET /crm/v8/Leads/search": {
    data: [{
      id: LEAD, Owner: { id: "3652397000000001", name: "Sam", email: "sam@example.com" }, Last_Name: "Ng", Full_Name: "Ana Ng", Email: "ana@example.com",
      Company: "Acme", Lead_Status: "Contacted", Description: "not shown to the model"
    }],
    info: { count: 1, page: 1, per_page: 25, more_records: false }
  },
  [`GET /crm/v8/Leads/${LEAD}/Notes`]: {
    data: [{ id: "3652397000000555001", Note_Title: "Intro", Note_Content: "Met at the trade show.", Owner: { id: "3652397000000001", name: "Sam", email: "sam@example.com" }, Created_Time: "2026-01-01T09:00:00+00:00", $is_shared_to_client: false }],
    info: { count: 1, page: 1, per_page: 25, more_records: false }
  },
  [`POST /crm/v8/Leads/${LEAD}/Notes`]: {
    data: [{ code: "SUCCESS", status: "success", message: "record added", details: { id: "3652397000000555002", Created_Time: "2026-01-02T09:00:00+00:00" } }]
  }
};

/** Answer requests to www.zohoapis.eu from REPLIES for the length of `run`; pass the rest on. */
async function withZoho<T>(run: () => Promise<T>): Promise<{ result: T; calls: ZohoCall[] }> {
  const calls: ZohoCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "www.zohoapis.eu") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method: init?.method ?? "GET", url, headers, body });
    const reply = REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ code: "INVALID_URL_PATTERN", message: "not found", status: "error" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: init?.method === "POST" ? 201 : 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(lastCall: { name: string; arguments: Record<string, unknown> }, answer: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "zoho_crm_search_records", arguments: { module: "Leads", email: "ana@example.com" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "zoho_crm_list_notes", arguments: { module: "Leads", recordId: LEAD } }] }),
    replyExchange(MODELS.openai, { id: "03", toolCalls: [{ id: "c3", ...lastCall }] }),
    replyExchange(MODELS.openai, { id: "04", text: answer })
  ];
}

const ADD_NOTE = { name: "zoho_crm_add_note", arguments: { module: "Leads", recordId: LEAD, title: "Call", content: "Asked for pricing; follow up Friday" } };

test("the agent finds the lead and reads its notes, and the approved note reaches Zoho CRM", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(ADD_NOTE, "Added the note to Ana Ng.") }, () => withZoho(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added the note to Ana Ng.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /crm/v8/Leads/search", `GET /crm/v8/Leads/${LEAD}/Notes`, `POST /crm/v8/Leads/${LEAD}/Notes`]);
  for (const call of calls) assert.equal(call.headers.Authorization, `Zoho-oauthtoken ${FIXTURE_TOKEN}`);
  assert.equal(calls[0]!.url.searchParams.get("email"), "ana@example.com");
  assert.deepEqual(calls[2]!.body, {
    data: [{ Note_Title: "Call", Note_Content: "Asked for pricing; follow up Friday", Parent_Id: { module: { api_name: "Leads" }, id: LEAD }, "$is_shared_to_client": false }]
  });

  const search = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(search.records[0].Full_Name, "Ana Ng");
  assert.deepEqual(search.records[0].Owner, { id: "3652397000000001", name: "Sam" }, "the owner's email is not shown to the model");
  assert.equal(search.records[0].Description, undefined, "fields outside the projection are not shown to the model");
  const notes = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(notes.notes[0].title, "Intro");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: zoho_crm_add_note (high) yes",
    "zoho_crm_search_records: ok",
    "zoho_crm_list_notes: ok",
    "zoho_crm_add_note: ok",
    "answer: Added the note to Ana Ng."
  ]);
});

test("a delete is refused and never reaches Zoho CRM", async (t) => {
  t.mock.method(console, "log", () => {});
  const remove = { name: "zoho_crm_delete_record", arguments: { module: "Leads", recordId: LEAD } };
  const { result: run, requests } = await withReplay({ exchanges: turns(remove, "Deleting needs a person.") }, () => withZoho(() => main(ENV)));
  assert.deepEqual(run.calls.map((c) => c.method), ["GET", "GET"]);
  assert.equal(run.result.toolResults[2]!.ok, false);
  assert.equal(requests[0]!.view.tools.includes("zoho_crm_delete_record"), false, "the example leaves the delete tool out");
});

test("the model is offered every Zoho CRM tool the example enables", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(ADD_NOTE, "ok") }, () => withZoho(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("zoho_crm_")).length, 7);
});

test("without ZOHO_CRM_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set ZOHO_CRM_ACCESS_TOKEN/);
});
