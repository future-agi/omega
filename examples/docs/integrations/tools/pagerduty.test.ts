// The PagerDuty agent: the model lists the triggered incidents, asks to acknowledge the newest and to add a
// note, and approveTool approves both. Both writes reach PagerDuty with the key in its header and the From
// address. Creating an incident, which pages people, is refused before any request leaves. PagerDuty's answers
// are served by a stand-in fetch in PagerDuty's own response format; the model's turns are replayed in
// OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./pagerduty.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const FIXTURE_KEY = "pagerduty-fixture-not-a-key";
const FIXTURE_EMAIL = "responder@example.com";
const ENV = { PAGERDUTY_API_KEY: FIXTURE_KEY, PAGERDUTY_FROM_EMAIL: FIXTURE_EMAIL };

interface PagerDutyCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const INCIDENT = (id: string, number: number, title: string, created: string) => ({
  id, incident_number: number, title, status: "triggered", urgency: "high", created_at: created,
  service: { id: "PSVC001", summary: "Checkout" }, html_url: `https://acme.pagerduty.com/incidents/${id}`,
  assignments: [{ assignee: { summary: "Ada Lovelace", email: "ada@example.com" } }]
});

/** Answer requests to api.pagerduty.com for the length of `run`; pass the rest on. */
async function withPagerDuty<T>(run: () => Promise<T>): Promise<{ result: T; calls: PagerDutyCall[] }> {
  const calls: PagerDutyCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.pagerduty.com") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const json = { "Content-Type": "application/json" };
    if (method === "GET" && url.pathname === "/incidents") {
      return new Response(JSON.stringify({ incidents: [INCIDENT("PINC002", 43, "Checkout latency", "2026-03-02T00:00:00Z"), INCIDENT("PINC001", 42, "Disk full", "2026-03-01T00:00:00Z")], more: false, offset: 0, limit: 25 }), { status: 200, headers: json });
    }
    if (method === "PUT" && url.pathname === "/incidents/PINC002") {
      return new Response(JSON.stringify({ incident: { ...INCIDENT("PINC002", 43, "Checkout latency", "2026-03-02T00:00:00Z"), status: "acknowledged" } }), { status: 200, headers: json });
    }
    if (method === "POST" && url.pathname === "/incidents/PINC002/notes") {
      return new Response(JSON.stringify({ note: { id: "PNOTE1", content: "Looking into it.", created_at: "2026-03-02T00:05:00Z", user: { summary: "Responder" } } }), { status: 201, headers: json });
    }
    return new Response(JSON.stringify({ error: { message: "Not Found", code: 2100 } }), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function approvedTurns() {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "pagerduty_list_incidents", arguments: { statuses: ["triggered"] } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [
      { id: "c2", name: "pagerduty_update_incident", arguments: { incidentId: "PINC002", status: "acknowledged" } },
      { id: "c3", name: "pagerduty_add_note", arguments: { incidentId: "PINC002", content: "Looking into it." } }
    ] }),
    replyExchange(MODELS.openai, { id: "03", text: "Acknowledged PINC002 and added a note." })
  ];
}

function refusedTurns() {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "pagerduty_list_incidents", arguments: { statuses: ["triggered"] } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "pagerduty_create_incident", arguments: { serviceId: "PSVC001", title: "Test page" } }] }),
    replyExchange(MODELS.openai, { id: "03", text: "That needs a person." })
  ];
}

test("the agent lists the triggered incidents, and the approved acknowledgement and note reach PagerDuty", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: approvedTurns() }, () => withPagerDuty(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Acknowledged PINC002 and added a note.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /incidents", "PUT /incidents/PINC002", "POST /incidents/PINC002/notes"]);
  assert.equal(calls[0]!.headers.Authorization, `Token token=${FIXTURE_KEY}`);
  assert.equal(calls[0]!.headers.From, undefined);
  assert.deepEqual(calls[0]!.url.searchParams.getAll("statuses[]"), ["triggered"]);
  assert.equal(calls[1]!.headers.From, FIXTURE_EMAIL);
  assert.equal(calls[2]!.headers.From, FIXTURE_EMAIL);
  assert.deepEqual(calls[1]!.body, { incident: { type: "incident_reference", status: "acknowledged" } });
  assert.deepEqual(calls[2]!.body, { note: { content: "Looking into it." } });

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(listed.items[0].id, "PINC002");
  assert.equal(listed.items[0].service, "Checkout");
  assert.ok(!JSON.stringify(listed).includes("ada@example.com"), "a responder's email is not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_KEY), "the key never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: pagerduty_update_incident (high) yes",
    "approval: pagerduty_add_note (high) yes",
    "pagerduty_list_incidents: ok",
    "pagerduty_update_incident: ok",
    "pagerduty_add_note: ok",
    "answer: Acknowledged PINC002 and added a note."
  ]);
});

test("creating an incident is refused and never reaches PagerDuty", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: refusedTurns() }, () => withPagerDuty(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: pagerduty_create_incident (critical) no",
    "pagerduty_list_incidents: ok",
    "pagerduty_create_incident: refused"
  ]);
});

test("the model is offered the eight PagerDuty tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: approvedTurns() }, () => withPagerDuty(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("pagerduty_")).length, 8);
});

test("without its environment the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set PAGERDUTY_API_KEY/);
  await assert.rejects(main({ PAGERDUTY_API_KEY: FIXTURE_KEY }), /PAGERDUTY_FROM_EMAIL/);
});
