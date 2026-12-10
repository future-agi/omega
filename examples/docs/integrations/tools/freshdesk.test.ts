// The Freshdesk agent: the model searches the open urgent tickets, asks for a private note on the first,
// approveTool approves it, and the note reaches Freshdesk with the key in the Basic header. A public
// note is refused before any request leaves. Freshdesk's answers are served by a stand-in fetch in
// Freshdesk's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./freshdesk.ts";

// A plainly fake key for the fixture; the tools only pass it through.
const FIXTURE_KEY = "freshdesk-fixture-not-a-key";
const ENV = { FRESHDESK_DOMAIN: "acme", FRESHDESK_API_KEY: FIXTURE_KEY };

interface FreshdeskCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, unknown> = {
  "GET /api/v2/search/tickets": {
    total: 1,
    results: [{ id: 1001, subject: "Printer on fire", description_text: "The printer is on fire", status: 2, priority: 4, requester_id: 77, tags: ["urgent"], custom_fields: { plan: "gold" } }]
  },
  "POST /api/v2/tickets/1001/notes": { id: 2001, private: true, created_at: "2026-01-01T00:00:00Z", body_text: "Support is looking into it." }
};

/** Answer requests to acme.freshdesk.com from REPLIES for the length of `run`; pass the rest on. */
async function withFreshdesk<T>(run: () => Promise<T>): Promise<{ result: T; calls: FreshdeskCall[] }> {
  const calls: FreshdeskCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "acme.freshdesk.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method: init?.method ?? "GET", url, headers, body });
    const reply = REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ description: "Not found", errors: [{ code: "invalid_value" }] }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(isPrivate: boolean) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "freshdesk_search_tickets", arguments: { query: "priority:4 AND status:2" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "freshdesk_add_note", arguments: { ticketId: "1001", body: "Support is looking into it.", private: isPrivate } }] }),
    replyExchange(MODELS.openai, { id: "03", text: isPrivate ? "Added a private note to ticket 1001." : "The public note needs a person to approve it." })
  ];
}

test("the agent searches the urgent tickets, and the approved private note reaches Freshdesk", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(true) }, () => withFreshdesk(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Added a private note to ticket 1001.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /api/v2/search/tickets", "POST /api/v2/tickets/1001/notes"]);
  assert.equal(calls[0]!.url.searchParams.get("query"), "\"priority:4 AND status:2\"");
  const basic = `Basic ${Buffer.from(`${FIXTURE_KEY}:X`).toString("base64")}`;
  assert.equal(calls[0]!.headers.Authorization, basic);
  assert.equal(calls[1]!.headers.Authorization, basic);
  assert.deepEqual(calls[1]!.body, { body: "Support is looking into it.", private: true });

  const search = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(search.tickets[0].id, 1001);
  assert.equal(search.tickets[0].customFields, undefined, "custom fields are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_KEY), "the key never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: freshdesk_add_note (high) yes",
    "freshdesk_search_tickets: ok",
    "freshdesk_add_note: ok",
    "answer: Added a private note to ticket 1001."
  ]);
});

test("a public note is refused and never reaches Freshdesk", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns(false) }, () => withFreshdesk(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: freshdesk_add_note (high) no",
    "freshdesk_search_tickets: ok",
    "freshdesk_add_note: refused"
  ]);
});

test("the model is offered every Freshdesk tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(true) }, () => withFreshdesk(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("freshdesk_")).length, 9);
});

test("without FRESHDESK_API_KEY the example stops before building the tools", async () => {
  await assert.rejects(main({ FRESHDESK_DOMAIN: "acme" }), /Set FRESHDESK_DOMAIN/);
});
