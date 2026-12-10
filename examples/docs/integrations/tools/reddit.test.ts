// The Reddit agent: the model reads a post, asks to comment on it, and approveTool approves a short comment, which
// reaches Reddit with the token in its header and the app's User-Agent. A long comment is refused before any request
// leaves. Reddit's answers are served by a stand-in fetch in Reddit's own response format; the model's turns are
// replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./reddit.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const FIXTURE_TOKEN = "reddit-fixture-not-a-token";
const USER_AGENT = "node:com.example.helper:1.0.0 (by /u/example_user)";
const ENV = { REDDIT_ACCESS_TOKEN: FIXTURE_TOKEN, REDDIT_USER_AGENT: USER_AGENT };

interface RedditCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly form: Record<string, string> | undefined;
}

const POST = {
  id: "abc123", name: "t3_abc123", subreddit: "typescript", title: "Narrowing with type guards", author: "example_author",
  selftext: "A short write-up.", score: 42, num_comments: 1, all_awardings: [{ id: "award" }]
};

const REPLIES: Record<string, unknown> = {
  "GET /comments/abc123": [
    { kind: "Listing", data: { after: null, children: [{ kind: "t3", data: POST }] } },
    { kind: "Listing", data: { after: null, children: [{ kind: "t1", data: { id: "c1", name: "t1_c1", author: "reader", body: "Nice.", replies: "" } }] } }
  ],
  "POST /api/comment": { json: { errors: [], data: { things: [{ kind: "t1", data: { id: "c9", name: "t1_c9", author: "example_user", body: "Thanks for the write-up.", parent_id: "t3_abc123" } }] } } }
};

/** Answer requests to oauth.reddit.com from REPLIES for the length of `run`; pass the rest on. */
async function withReddit<T>(run: () => Promise<T>): Promise<{ result: T; calls: RedditCall[] }> {
  const calls: RedditCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "oauth.reddit.com") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    const form = init?.body === undefined ? undefined : Object.fromEntries(new URLSearchParams(String(init.body)));
    calls.push({ method: init?.method ?? "GET", url, headers, form });
    const reply = REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ message: "Not Found", error: 404 }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(text: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "reddit_get_post", arguments: { id: "abc123" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: "reddit_comment", arguments: { parentFullname: "t3_abc123", text } }] }),
    replyExchange(MODELS.openai, { id: "03", text: text.length > 280 ? "That comment needs a person to approve it." : "Thanked the author." })
  ];
}

test("the agent reads the post, and the approved comment reaches Reddit", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("Thanks for the write-up.") }, () => withReddit(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Thanked the author.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /comments/abc123", "POST /api/comment"]);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `bearer ${FIXTURE_TOKEN}`);
    assert.equal(call.headers["User-Agent"], USER_AGENT);
    assert.ok(!call.url.href.includes(FIXTURE_TOKEN), "the token is never in the URL");
  }
  assert.deepEqual(calls[1]!.form, { api_type: "json", thing_id: "t3_abc123", text: "Thanks for the write-up." });

  const post = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(post.post.title, "Narrowing with type guards");
  assert.equal(post.post.all_awardings, undefined, "fields outside the projection are not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: reddit_comment (high) yes",
    "reddit_get_post: ok",
    "reddit_comment: ok",
    "answer: Thanked the author."
  ]);
});

test("a long comment is refused and never reaches Reddit", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("x".repeat(400)) }, () => withReddit(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: reddit_comment (high) no",
    "reddit_get_post: ok",
    "reddit_comment: refused"
  ]);
});

test("the model is offered the Reddit tools, and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("ok") }, () => withReddit(() => main(ENV)));
  const names = requests[0]!.view.tools.filter((name) => name.startsWith("reddit_"));
  assert.equal(names.length, 6);
  assert.ok(!names.includes("reddit_delete"));
});

test("without the Reddit settings the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set REDDIT_ACCESS_TOKEN/);
});
