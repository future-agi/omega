// The Datadog agent: the model searches the last 15 minutes of checkout error logs, then posts an event
// that states the finding; approveTool approves the event and it reaches Datadog with both keys in their
// headers. A downtime the model asks for is refused before any request leaves. Datadog's answers are
// served by a stand-in fetch in Datadog's own response format; the model's turns are replayed in
// OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./datadog.ts";

// Plainly fake keys for the fixture; the tools only pass them through.
const ENV = { DD_API_KEY: "datadog-fixture-api", DD_APP_KEY: "datadog-fixture-app" };

interface DatadogCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const DATADOG_REPLIES: Record<string, unknown> = {
  "POST /api/v2/logs/events/search": {
    data: [
      { id: "l1", type: "log", attributes: { timestamp: "2026-11-20T10:01:00.000Z", service: "checkout", host: "web-1", status: "error", message: "payment gateway timeout", attributes: { usr: { email: "ada@example.com" } } } },
      { id: "l2", type: "log", attributes: { timestamp: "2026-11-20T10:02:00.000Z", service: "checkout", host: "web-2", status: "error", message: "payment gateway timeout" } }
    ],
    meta: { page: {} }
  },
  "POST /api/v1/events": { status: "ok", event: { id: 77, id_str: "77", title: "Checkout errors", url: "https://app.datadoghq.com/event/event?id=77" } }
};

/** Answer requests to api.datadoghq.com from DATADOG_REPLIES for the length of `run`; pass the rest on. */
async function withDatadog<T>(run: () => Promise<T>): Promise<{ result: T; calls: DatadogCall[] }> {
  const calls: DatadogCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.datadoghq.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = DATADOG_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ errors: ["not found"] }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

const SEARCH = { query: "service:checkout status:error", from: "now-15m", to: "now" };

function turns(second: { name: string; arguments: Record<string, unknown> }, answer: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "datadog_search_logs", arguments: SEARCH }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", ...second }] }),
    replyExchange(MODELS.openai, { id: "03", text: answer })
  ];
}

const POST_EVENT = { name: "datadog_post_event", arguments: { title: "Checkout errors", text: "2 payment gateway timeouts on checkout in 15 minutes", alertType: "error", tags: ["service:checkout"] } };

test("the agent searches the error logs, and the approved event reaches Datadog", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(POST_EVENT, "Posted event 77: two payment gateway timeouts.") }, () => withDatadog(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Posted event 77: two payment gateway timeouts.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["POST /api/v2/logs/events/search", "POST /api/v1/events"]);
  for (const call of calls) {
    assert.equal(call.headers["DD-API-KEY"], ENV.DD_API_KEY);
    assert.equal(call.headers["DD-APPLICATION-KEY"], ENV.DD_APP_KEY);
    assert.equal(call.url.search, "");
  }
  assert.deepEqual((calls[0]!.body as { filter: unknown }).filter, SEARCH);
  assert.deepEqual(calls[1]!.body, { title: "Checkout errors", text: "2 payment gateway timeouts on checkout in 15 minutes", alert_type: "error", tags: ["service:checkout"] });

  const logs = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(logs.logs.length, 2);
  assert.equal(logs.logs[0].attributes, undefined, "log attributes are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes("ada@example.com"));
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(ENV.DD_API_KEY), "the keys never reach the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: datadog_post_event (high) yes",
    "datadog_search_logs: ok",
    "datadog_post_event: ok",
    "answer: Posted event 77: two payment gateway timeouts."
  ]);
});

test("a downtime is refused and never reaches Datadog", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const downtime = { name: "datadog_schedule_downtime", arguments: { monitorId: "1001", end: new Date(Date.now() + 3_600_000).toISOString() } };
  const { result: run } = await withReplay({ exchanges: turns(downtime, "Silencing the monitor needs a person.") }, () => withDatadog(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.url.pathname), ["/api/v2/logs/events/search"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: datadog_schedule_downtime (critical) no",
    "datadog_search_logs: ok",
    "datadog_schedule_downtime: refused"
  ]);
});

test("the model is offered every Datadog tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(POST_EVENT, "Done.") }, () => withDatadog(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("datadog_")).length, 8);
});

test("without both keys the example stops before building the tools", async () => {
  await assert.rejects(main({ DD_API_KEY: ENV.DD_API_KEY }), /Set DD_API_KEY and DD_APP_KEY/);
});
