// The Attio agent: the model queries companies by domain, asks to add a note, approveTool approves it, and
// the note reaches Attio with the key in its header. A record update is refused before any request leaves.
// Attio's answers are served by a stand-in fetch in Attio's own response format; the model's turns are
// replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./attio.ts";

const FIXTURE_KEY = "attio-fixture-key";
const ENV = { ATTIO_API_KEY: FIXTURE_KEY };
const COMPANY = "5c7e3f10-2a4b-4c8d-9e1f-0a1b2c3d4e5f";

interface AttioCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, unknown> = {
  "POST /v2/objects/companies/records/query": {
    data: [{
      id: { workspace_id: "w", object_id: "o", record_id: COMPANY },
      created_at: "2026-11-01T00:00:00.000Z",
      values: { name: [{ attribute_type: "text", value: "Acme", created_by_actor: { type: "user", id: "u" } }], domains: [{ attribute_type: "domain", domain: "acme.com" }] }
    }]
  },
  "POST /v2/notes": { data: { id: { workspace_id: "w", note_id: "n1" }, parent_object: "companies", parent_record_id: COMPANY, title: "Renewal call", content_plaintext: "Booked for Friday.", created_at: "2026-11-20T00:00:00Z" } }
};

/** Answer requests to api.attio.com from REPLIES for the length of `run`; pass the rest on. */
async function withAttio<T>(run: () => Promise<T>): Promise<{ result: T; calls: AttioCall[] }> {
  const calls: AttioCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.attio.com") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = REPLIES[`${method} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ status_code: 404, code: "not_found", message: "no" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

const QUERY = { object: "companies", filter: { domains: { domain: { $eq: "acme.com" } } } };

function turns(write: "note" | "update") {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "attio_query_records", arguments: QUERY }] }),
    replyExchange(MODELS.openai, {
      id: "02",
      toolCalls: [write === "note"
        ? { id: "c2", name: "attio_create_note", arguments: { parentObject: "companies", parentRecordId: COMPANY, title: "Renewal call", content: "Booked for Friday." } }
        : { id: "c2", name: "attio_update_record", arguments: { object: "companies", recordId: COMPANY, values: { name: "Acme Inc" } } }]
    }),
    replyExchange(MODELS.openai, { id: "03", text: write === "note" ? "Added the note to Acme." : "Changing a company needs a person to approve it." })
  ];
}

test("the agent finds the company, and the approved note reaches Attio", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("note") }, () => withAttio(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added the note to Acme.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["POST /v2/objects/companies/records/query", "POST /v2/notes"]);
  for (const call of calls) assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_KEY}`);
  assert.deepEqual((calls[0]!.body as { filter: unknown }).filter, QUERY.filter);
  assert.deepEqual(calls[1]!.body, { data: { parent_object: "companies", parent_record_id: COMPANY, title: "Renewal call", format: "plaintext", content: "Booked for Friday." } });

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(found.records[0].id, COMPANY);
  assert.deepEqual(found.records[0].values, { name: "Acme", domains: "acme.com" });
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_KEY), "the key never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: attio_create_note (high) yes",
    "attio_query_records: ok",
    "attio_create_note: ok",
    "answer: Added the note to Acme."
  ]);
});

test("a record update is refused and never reaches Attio", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("update") }, () => withAttio(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["POST"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: attio_update_record (high) no",
    "attio_query_records: ok",
    "attio_update_record: refused"
  ]);
});

test("the model is offered the read and write tools and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("note") }, () => withAttio(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("attio_"));
  assert.equal(offered.length, 7);
  assert.ok(!offered.includes("attio_delete_record"));
});

test("without ATTIO_API_KEY the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set ATTIO_API_KEY/);
});
