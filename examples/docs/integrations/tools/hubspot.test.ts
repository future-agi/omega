// The HubSpot agent: the model searches for a contact, asks to add a note, approveTool approves it, and the note
// reaches HubSpot with the token in its header and the contact as its association. A record update is refused
// before any request leaves. HubSpot's answers are served by a stand-in fetch in HubSpot's own response format;
// the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./hubspot.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "hubspot-fixture-not-a-token";
const ENV = { HUBSPOT_ACCESS_TOKEN: FIXTURE_TOKEN };

interface HubSpotCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown> | undefined;
}

const HUBSPOT_REPLIES: Record<string, unknown> = {
  "POST /crm/v3/objects/contacts/search": {
    total: 1,
    results: [{ id: "501", properties: { email: "ada@example.com", firstname: "Ada", hs_object_id: "501" }, createdAt: "2024-01-01T00:00:00Z", updatedAt: "2024-02-01T00:00:00Z", archived: false }]
  },
  "POST /crm/v3/objects/notes": {
    id: "9001", properties: { hs_note_body: "asked for a renewal quote", hs_timestamp: "2024-03-01T00:00:00Z" }, createdAt: "2024-03-01T00:00:00Z", updatedAt: "2024-03-01T00:00:00Z", archived: false
  }
};

/** Answer requests to api.hubapi.com from HUBSPOT_REPLIES for the length of `run`; pass the rest on. */
async function withHubSpot<T>(run: () => Promise<T>): Promise<{ result: T; calls: HubSpotCall[] }> {
  const calls: HubSpotCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.hubapi.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as Record<string, unknown>);
    calls.push({ method: init?.method ?? "GET", url, headers, body });
    const reply = HUBSPOT_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ status: "error", category: "OBJECT_NOT_FOUND", message: "not found" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(write: "note" | "update") {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "hubspot_search_objects", arguments: { objectType: "contacts", filters: [{ propertyName: "email", operator: "EQ", value: "ada@example.com" }], properties: ["email", "firstname"] } }] }),
    write === "note"
      ? replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "hubspot_create_note", arguments: { body: "asked for a renewal quote", associations: [{ objectType: "contacts", id: "501" }] } }] })
      : replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "hubspot_update_object", arguments: { objectType: "contacts", id: "501", properties: { lifecyclestage: "customer" } } }] }),
    replyExchange(MODELS.openai, { id: "03", text: write === "note" ? "Added the note to Ada's record." : "Changing the record needs a person to approve it." })
  ];
}

test("the agent finds the contact, and the approved note reaches HubSpot", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("note") }, () => withHubSpot(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added the note to Ada's record.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["POST /crm/v3/objects/contacts/search", "POST /crm/v3/objects/notes"]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(calls[0]!.body?.filterGroups, [{ filters: [{ propertyName: "email", operator: "EQ", value: "ada@example.com" }] }]);
  const note = calls[1]!.body as { properties: Record<string, string>; associations: Array<{ to: { id: string } }> };
  assert.equal(note.properties.hs_note_body, "asked for a renewal quote");
  assert.deepEqual(note.associations.map((a) => a.to.id), ["501"]);

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(found.results[0].properties.email, "ada@example.com");
  assert.equal(found.truncated, false);
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: hubspot_create_note (high) yes",
    "hubspot_search_objects: ok",
    "hubspot_create_note: ok",
    "answer: Added the note to Ada's record."
  ]);
});

test("a record update is refused and never reaches HubSpot", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("update") }, () => withHubSpot(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.url.pathname), ["/crm/v3/objects/contacts/search"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: hubspot_update_object (high) no",
    "hubspot_search_objects: ok",
    "hubspot_update_object: refused"
  ]);
});

test("the model is offered all eight HubSpot tools, the archive tool included", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("note") }, () => withHubSpot(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("hubspot_"));
  assert.equal(offered.length, 8);
  assert.ok(offered.includes("hubspot_delete_object"));
});

test("without HUBSPOT_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set HUBSPOT_ACCESS_TOKEN/);
});
