// The Airtable agent: the model looks for the lead, finds none, and asks to create it; approveTool
// approves the create, and it reaches Airtable with the token in its header. A create of more than
// three records is refused before any request leaves. Airtable's answers are served by a stand-in
// fetch in Airtable's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./airtable.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "airtable-fixture-not-a-token";
const ENV = { AIRTABLE_TOKEN: FIXTURE_TOKEN };
const BASE = "appFixture0000001";

interface AirtableCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const AIRTABLE_REPLIES: Record<string, unknown> = {
  [`GET /v0/${BASE}/Leads`]: { records: [] },
  [`POST /v0/${BASE}/Leads`]: {
    records: [{ id: "recFixture000001", createdTime: "2024-05-01T10:00:00.000Z", fields: { Name: "Grace Hopper", Status: "New" } }]
  }
};

/** Answer requests to api.airtable.com from AIRTABLE_REPLIES for the length of `run`; pass the rest on. */
async function withAirtable<T>(run: () => Promise<T>): Promise<{ result: T; calls: AirtableCall[] }> {
  const calls: AirtableCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.airtable.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = AIRTABLE_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ error: "NOT_FOUND" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(count: number) {
  const records = Array.from({ length: count }, () => ({ fields: { Name: "Grace Hopper", Status: "New" } }));
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "airtable_list_records", arguments: { baseId: BASE, table: "Leads", filterByFormula: "{Name}='Grace Hopper'", maxRecords: 1 } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "airtable_create_records", arguments: { baseId: BASE, table: "Leads", records } }] }),
    replyExchange(MODELS.openai, { id: "03", text: count <= 3 ? "Added Grace Hopper as recFixture000001." : "Adding that many records needs a person." })
  ];
}

test("the agent finds no lead, and the approved create reaches Airtable", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(1) }, () => withAirtable(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added Grace Hopper as recFixture000001.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET /v0/${BASE}/Leads`, `POST /v0/${BASE}/Leads`]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.equal(calls[0]!.url.searchParams.get("filterByFormula"), "{Name}='Grace Hopper'");
  assert.deepEqual(calls[1]!.body, { records: [{ fields: { Name: "Grace Hopper", Status: "New" } }] });

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(listed, { records: [], truncated: false });
  const created = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(created.records[0].id, "recFixture000001");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: airtable_create_records (high) yes",
    "airtable_list_records: ok",
    "airtable_create_records: ok",
    "answer: Added Grace Hopper as recFixture000001."
  ]);
});

test("a create of more than three records is refused and never reaches Airtable", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns(4) }, () => withAirtable(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: airtable_create_records (high) no",
    "airtable_list_records: ok",
    "airtable_create_records: refused"
  ]);
});

test("the model is offered every Airtable tool, delete included", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(1) }, () => withAirtable(() => main(ENV)));
  assert.deepEqual(requests[0]!.view.tools.filter((name) => name.startsWith("airtable_")).sort(), [
    "airtable_create_records", "airtable_delete_records", "airtable_get_base_schema", "airtable_get_record", "airtable_list_bases", "airtable_list_records", "airtable_update_records"
  ]);
});

test("without AIRTABLE_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set AIRTABLE_TOKEN/);
});
