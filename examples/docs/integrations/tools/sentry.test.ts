// The Sentry agent: the model lists the unresolved issues, asks to resolve WEB-1A, approveTool approves
// it, and the update reaches Sentry with the token in its header. Any other change is refused before a
// request leaves. Sentry's answers are served by a stand-in fetch in Sentry's own response format; the
// model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./sentry.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "sentry-fixture-not-a-token";
const ENV = { SENTRY_ORG: "acme", SENTRY_AUTH_TOKEN: FIXTURE_TOKEN };

interface SentryCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const ISSUE = {
  id: "1001", shortId: "WEB-1A", title: "TypeError: x is undefined", culprit: "app/main in render", level: "error", status: "unresolved",
  count: "42", userCount: 7, firstSeen: "2026-11-01T10:00:00Z", lastSeen: "2026-11-19T10:00:00Z",
  permalink: "https://sentry.io/organizations/acme/issues/1001/", project: { id: "11", slug: "web" },
  stats: { "24h": [[1, 2]] }, participants: [{ id: "5", email: "ada@example.com" }]
};

/** Answer requests to sentry.io from the fixtures below for the length of `run`; pass the rest on. */
async function withSentry<T>(run: () => Promise<T>): Promise<{ result: T; calls: SentryCall[] }> {
  const calls: SentryCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "sentry.io") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    if (method === "GET" && url.pathname === "/api/0/organizations/acme/issues/") return json([ISSUE]);
    if (method === "PUT" && url.pathname === "/api/0/organizations/acme/issues/WEB-1A/") return json({ ...ISSUE, status: "resolved" });
    return new Response(JSON.stringify({ detail: "Not found" }), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(status: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "sentry_list_issues", arguments: {} }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "sentry_update_issue", arguments: { issueId: "WEB-1A", status } }] }),
    replyExchange(MODELS.openai, { id: "03", text: status === "resolved" ? "Resolved WEB-1A." : "Ignoring an issue needs a person." })
  ];
}

test("the agent lists the unresolved issues, and the approved resolve reaches Sentry", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("resolved") }, () => withSentry(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Resolved WEB-1A.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [
    "GET /api/0/organizations/acme/issues/",
    "PUT /api/0/organizations/acme/issues/WEB-1A/"
  ]);
  assert.equal(calls[0]!.url.searchParams.get("query"), "is:unresolved");
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(calls[1]!.body, { status: "resolved" });

  const issues = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(issues.issues[0].shortId, "WEB-1A");
  assert.equal(issues.issues[0].participants, undefined, "fields outside the projection are not shown to the model");
  assert.equal(issues.truncated, false);
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: sentry_update_issue (high) yes",
    "sentry_list_issues: ok",
    "sentry_update_issue: ok",
    "answer: Resolved WEB-1A."
  ]);
});

test("any other change is refused and never reaches Sentry", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("ignored") }, () => withSentry(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: sentry_update_issue (high) no",
    "sentry_list_issues: ok",
    "sentry_update_issue: refused"
  ]);
});

test("the model is offered the read tools and the update tool, and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("resolved") }, () => withSentry(() => main(ENV)));
  assert.deepEqual(requests[0]!.view.tools.filter((name) => name.startsWith("sentry_")).sort(), [
    "sentry_get_issue", "sentry_get_latest_event", "sentry_list_issues", "sentry_list_projects", "sentry_update_issue"
  ]);
});

test("without SENTRY_ORG and SENTRY_AUTH_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set SENTRY_ORG/);
  await assert.rejects(main({ SENTRY_ORG: "acme" }), /Set SENTRY_ORG/);
});
