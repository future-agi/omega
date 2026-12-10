// The X agent: the model searches recent posts, asks to reply to the one it found, and approveTool approves a
// short reply, which reaches X with the bearer token in its header. A reply over the limit is refused before any
// request leaves. X's answers are served by a stand-in fetch in X's own response format; the model's turns are
// replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./twitter.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "x-fixture-not-a-token";
const ENV = { X_BEARER_TOKEN: FIXTURE_TOKEN };

interface XCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const X_REPLIES: Record<string, unknown> = {
  "GET /2/tweets/search/recent": {
    data: [{ id: "1790000000000000001", text: "How do I add tools to Omega?", author_id: "42", created_at: "2024-05-01T10:00:00.000Z", edit_history_tweet_ids: ["1790000000000000001"] }],
    meta: { result_count: 1 }
  },
  "POST /2/tweets": { data: { id: "1790000000000000002", text: "reply" } }
};

/** Answer requests to api.x.com from X_REPLIES for the length of `run`; pass the rest on. */
async function withX<T>(run: () => Promise<T>): Promise<{ result: T; calls: XCall[] }> {
  const calls: XCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.x.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = X_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ title: "Not Found Error", status: 404 }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(reply: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "x_search_recent", arguments: { query: "omega tools -is:retweet", maxResults: 10 } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "x_create_post", arguments: { text: reply, replyToId: "1790000000000000001" } }] }),
    replyExchange(MODELS.openai, { id: "03", text: reply.length <= 200 ? "Replied with the docs link." : "That reply needs a person to approve it." })
  ];
}

test("the agent finds a post, and the approved reply reaches X", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("Start with the tools guide.") }, () => withX(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Replied with the docs link.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /2/tweets/search/recent", "POST /2/tweets"]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
    assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token is never in the URL");
  }
  assert.equal(calls[0]!.url.searchParams.get("query"), "omega tools -is:retweet");
  assert.deepEqual(calls[1]!.body, { text: "Start with the tools guide.", reply: { in_reply_to_tweet_id: "1790000000000000001" } });

  const found = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(found.posts[0].id, "1790000000000000001");
  assert.equal(found.posts[0].edit_history_tweet_ids, undefined, "fields outside the projection are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: x_create_post (high) yes",
    "x_search_recent: ok",
    "x_create_post: ok",
    "answer: Replied with the docs link."
  ]);
});

test("a reply over the limit is refused and never reaches X", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("x".repeat(250)) }, () => withX(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: x_create_post (high) no",
    "x_search_recent: ok",
    "x_create_post: refused"
  ]);
});

test("the model is offered all seven X tools, delete included", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("ok") }, () => withX(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("x_"));
  assert.equal(names.length, 7);
  assert.ok(names.includes("x_delete_post"));
});

test("without X_BEARER_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set X_BEARER_TOKEN/);
});
