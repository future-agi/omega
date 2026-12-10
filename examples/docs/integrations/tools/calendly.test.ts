// The Calendly agent: the model lists the week's events, asks for a single-use link, approveTool
// approves it, and the link request reaches Calendly with the token in its header. A cancellation is
// refused before any request leaves. Calendly's answers are served by a stand-in fetch in Calendly's
// own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./calendly.ts";

const FIXTURE_TOKEN = "calendly-fixture-token";
const ENV = { CALENDLY_TOKEN: FIXTURE_TOKEN };
const API = "https://api.calendly.com";

interface CalendlyCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const REPLIES: Record<string, unknown> = {
  "GET /users/me": { resource: { uri: `${API}/users/1001`, name: "Ada", email: "ada@example.com", timezone: "Europe/London" } },
  "GET /scheduled_events": {
    collection: [{ uri: `${API}/scheduled_events/7`, name: "Intro call", status: "active", start_time: "2026-11-18T10:00:00Z", end_time: "2026-11-18T10:30:00Z", event_type: `${API}/event_types/5` }],
    pagination: { next_page: null }
  },
  "POST /scheduling_links": { resource: { booking_url: "https://calendly.com/d/abc-123/intro", owner: `${API}/event_types/5`, owner_type: "EventType" } }
};

/** Answer requests to api.calendly.com from REPLIES for the length of `run`; pass the rest on. */
async function withCalendly<T>(run: () => Promise<T>): Promise<{ result: T; calls: CalendlyCall[] }> {
  const calls: CalendlyCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.calendly.com") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = REPLIES[`${method} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ title: "Resource Not Found" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: method === "POST" ? 201 : 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(write: "link" | "cancel") {
  const second = write === "link"
    ? { id: "c2", name: "calendly_create_scheduling_link", arguments: { eventTypeUuid: "5" } }
    : { id: "c2", name: "calendly_cancel_event", arguments: { eventUuid: "7", reason: "ill" } };
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "calendly_list_scheduled_events", arguments: { minStartTime: "2026-11-16T00:00:00Z", maxStartTime: "2026-11-22T23:59:59Z" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [second] }),
    replyExchange(MODELS.openai, { id: "03", text: write === "link" ? "You have an Intro call on 18 November. Your link: https://calendly.com/d/abc-123/intro" : "Cancelling the Intro call needs a person to approve it." })
  ];
}

test("the agent lists the week's events, and the approved single-use link reaches Calendly", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("link") }, () => withCalendly(() => main(ENV)));
  const { result, calls } = run;

  assert.match(String(result.content), /calendly\.com\/d\/abc-123\/intro/);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /users/me", "GET /scheduled_events", "POST /scheduling_links"]);
  for (const call of calls) assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.equal(calls[1]!.url.searchParams.get("user"), `${API}/users/1001`);
  assert.equal(calls[1]!.url.searchParams.get("min_start_time"), "2026-11-16T00:00:00Z");
  assert.deepEqual(calls[2]!.body, { max_event_count: 1, owner: `${API}/event_types/5`, owner_type: "EventType" });

  const events = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(events.events[0].name, "Intro call");
  const link = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(link.bookingUrl, "https://calendly.com/d/abc-123/intro");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: calendly_create_scheduling_link (high) yes",
    "calendly_list_scheduled_events: ok",
    "calendly_create_scheduling_link: ok",
    `answer: ${String(result.content)}`
  ]);
});

test("a cancellation is refused and does not reach Calendly", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("cancel") }, () => withCalendly(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET", "GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: calendly_cancel_event (critical) no",
    "calendly_list_scheduled_events: ok",
    "calendly_cancel_event: refused"
  ]);
});

test("the model is offered every Calendly tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("link") }, () => withCalendly(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("calendly_")).length, 7);
});

test("without CALENDLY_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set CALENDLY_TOKEN/);
});
