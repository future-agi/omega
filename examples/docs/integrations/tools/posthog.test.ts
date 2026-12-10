// The PostHog agent: the model runs a HogQL query for daily signups, captures an event after approveTool
// approves it, and summarizes the rows. A feature flag change is refused before any request leaves.
// PostHog's answers are served by a stand-in fetch in PostHog's own response format; the model's turns
// are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./posthog.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const FIXTURE_KEY = "fixture-posthog-token";
const FIXTURE_PROJECT_KEY = "fixture-posthog-project-key";
const ENV = { POSTHOG_PERSONAL_API_KEY: FIXTURE_KEY, POSTHOG_PROJECT_ID: "1001", POSTHOG_PROJECT_API_KEY: FIXTURE_PROJECT_KEY };
const HOGQL = "SELECT toDate(timestamp) AS day, count() AS signups FROM events WHERE event = 'signup' GROUP BY day ORDER BY day";

interface PostHogCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const POSTHOG_REPLIES: Record<string, unknown> = {
  "POST /api/projects/1001/query/": {
    columns: ["day", "signups"], types: [["day", "Date"], ["signups", "UInt64"]],
    results: [["2026-03-02", 12], ["2026-03-03", 18]], hogql: HOGQL
  },
  "POST /i/v0/e/": { status: 1 }
};

/** Answer requests to us.posthog.com from POSTHOG_REPLIES for the length of `run`; pass the rest on. */
async function withPostHog<T>(run: () => Promise<T>): Promise<{ result: T; calls: PostHogCall[] }> {
  const calls: PostHogCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "us.posthog.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = POSTHOG_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ type: "invalid_request", code: "not_found" }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(secondCall: { name: string; arguments: Record<string, unknown> }, answer: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "posthog_query", arguments: { hogql: HOGQL } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", ...secondCall }] }),
    replyExchange(MODELS.openai, { id: "03", text: answer })
  ];
}

const CAPTURE = { name: "posthog_capture_event", arguments: { event: "weekly_signups_reported", distinctId: "analyst-agent" } };
const SUMMARY = "Signups were 12 on 2026-03-02 and 18 on 2026-03-03.";

test("the agent queries daily signups, the approved event is captured, and the rows are summarized", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(CAPTURE, SUMMARY) }, () => withPostHog(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, SUMMARY);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["POST /api/projects/1001/query/", "POST /i/v0/e/"]);
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_KEY}`);
  assert.deepEqual(calls[0]!.body, { query: { kind: "HogQLQuery", query: HOGQL } });
  assert.equal(calls[1]!.headers.Authorization, undefined, "the personal key is not sent to the capture endpoint");
  assert.deepEqual(calls[1]!.body, { api_key: FIXTURE_PROJECT_KEY, event: "weekly_signups_reported", distinct_id: "analyst-agent" });

  const query = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(query, { columns: ["day", "signups"], rows: [["2026-03-02", 12], ["2026-03-03", 18]], truncated: false });
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_KEY), "the key never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: posthog_capture_event (high) yes",
    "posthog_query: ok",
    "posthog_capture_event: ok",
    `answer: ${SUMMARY}`
  ]);
});

test("a feature flag change is refused and never reaches PostHog", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const flag = { name: "posthog_update_feature_flag", arguments: { flagId: "12", active: false } };
  const { result: run } = await withReplay({ exchanges: turns(flag, "The flag change needs a person.") }, () => withPostHog(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.url.pathname), ["/api/projects/1001/query/"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: posthog_update_feature_flag (critical) no",
    "posthog_query: ok",
    "posthog_update_feature_flag: refused"
  ]);
});

test("the model is offered seven PostHog tools, with the delete tool left out", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(CAPTURE, SUMMARY) }, () => withPostHog(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("posthog_"));
  assert.equal(offered.length, 7);
  assert.ok(!offered.includes("posthog_delete_person"));
});

test("without the PostHog variables the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set POSTHOG_PERSONAL_API_KEY/);
});
