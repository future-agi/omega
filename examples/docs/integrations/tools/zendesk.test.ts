// The Zendesk agent: the model reads the ticket, asks to add a comment, and approveTool approves an internal
// note, which reaches Zendesk with the Basic credential in its header. A long public reply is refused before any
// request leaves. Zendesk's answers are served by a stand-in fetch in Zendesk's own response format; the model's
// turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./zendesk.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const FIXTURE_TOKEN = "zendesk-fixture-not-a-token";
const ENV = { ZENDESK_SUBDOMAIN: "fixture-co", ZENDESK_EMAIL: "agent@example.com", ZENDESK_API_TOKEN: FIXTURE_TOKEN };
const BASIC = `Basic ${Buffer.from(`agent@example.com/token:${FIXTURE_TOKEN}`).toString("base64")}`;

interface ZendeskCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, unknown> = {
  "GET /api/v2/tickets/35436.json": { ticket: { id: 35436, subject: "Printer on fire", status: "open", priority: "high", requester_id: 7, via: { channel: "web" } } },
  "PUT /api/v2/tickets/35436.json": { ticket: { id: 35436, subject: "Printer on fire", status: "open", updated_at: "2024-05-02T10:00:00Z" } }
};

/** Answer requests to fixture-co.zendesk.com from REPLIES for the length of `run`; pass the rest on. */
async function withZendesk<T>(run: () => Promise<T>): Promise<{ result: T; calls: ZendeskCall[] }> {
  const calls: ZendeskCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "fixture-co.zendesk.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ error: "RecordNotFound" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(comment: { body: string; public: boolean }) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "zendesk_get_ticket", arguments: { id: 35436 } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "zendesk_add_comment", arguments: { id: 35436, ...comment } }] }),
    replyExchange(MODELS.openai, { id: "03", text: comment.public && comment.body.length > 300 ? "That reply needs a person to approve it." : "Noted on ticket 35436." })
  ];
}

test("the agent reads the ticket, and the approved internal note reaches Zendesk", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns({ body: "Vendor called.", public: false }) }, () => withZendesk(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Noted on ticket 35436.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /api/v2/tickets/35436.json", "PUT /api/v2/tickets/35436.json"]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, BASIC);
    assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token is never in the URL");
  }
  assert.deepEqual(calls[1]!.body, { ticket: { comment: { body: "Vendor called.", public: false } } });

  const ticket = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(ticket.subject, "Printer on fire");
  assert.equal(ticket.via, undefined, "fields outside the projection are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: zendesk_add_comment (high) yes",
    "zendesk_get_ticket: ok",
    "zendesk_add_comment: ok",
    "answer: Noted on ticket 35436."
  ]);
});

test("a long public reply is refused and never reaches Zendesk", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns({ body: "x".repeat(400), public: true }) }, () => withZendesk(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: zendesk_add_comment (high) no",
    "zendesk_get_ticket: ok",
    "zendesk_add_comment: refused"
  ]);
});

test("the model is offered the Zendesk tools, and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns({ body: "ok", public: false }) }, () => withZendesk(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("zendesk_"));
  assert.equal(names.length, 7);
  assert.ok(!names.includes("zendesk_delete_ticket"));
});

test("without the Zendesk settings the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set ZENDESK_SUBDOMAIN/);
});

test("the example imports the Zendesk tools from @omega/core, not from a built file", () => {
  const source = readFileSync(new URL("./zendesk.ts", import.meta.url), "utf8");
  assert.ok(source.includes('import { runAgent, createZendeskTools } from "@omega/core";'));
  assert.ok(!source.includes("packages/core/dist/"));
});
