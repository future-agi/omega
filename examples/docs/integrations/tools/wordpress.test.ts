// The WordPress agent: the model creates a draft post, asks to publish it, approveTool approves both, and
// the requests reach WordPress with the application password in the Authorization header only. A trash is
// not even offered. WordPress's answers are served by a stand-in fetch in WordPress's own response format;
// the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./wordpress.ts";

// Plainly fake values for the fixture; the tools only pass them through.
const ENV = {
  WORDPRESS_SITE_URL: "https://blog.example.com",
  WORDPRESS_USERNAME: "editor",
  WORDPRESS_APP_PASSWORD: "wordpress-fixture-not-a-password"
};
const BASIC = `Basic ${Buffer.from(`${ENV.WORDPRESS_USERNAME}:${ENV.WORDPRESS_APP_PASSWORD}`).toString("base64")}`;

interface WordPressCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const DRAFT = {
  id: 1001, date: "2026-11-20T09:00:00", status: "draft", slug: "hello", link: "https://blog.example.com/?p=1001", author: 3,
  title: { rendered: "Hello" }, excerpt: { rendered: "<p>A first post.</p>" }, content: { rendered: "<p>A first post.</p>" }
};

const WORDPRESS_REPLIES: Record<string, { status: number; body: unknown }> = {
  "POST /wp-json/wp/v2/posts": { status: 201, body: DRAFT },
  "POST /wp-json/wp/v2/posts/1001": { status: 200, body: { ...DRAFT, status: "publish" } }
};

/** Answer requests to blog.example.com from WORDPRESS_REPLIES for the length of `run`; pass the rest on. */
async function withWordPress<T>(run: () => Promise<T>): Promise<{ result: T; calls: WordPressCall[] }> {
  const calls: WordPressCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "blog.example.com") return previous(input, init);
    calls.push({
      method: init?.method ?? "GET",
      url,
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    });
    const reply = WORDPRESS_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    if (reply === undefined) return new Response(JSON.stringify({ code: "rest_no_route", message: "No route", data: { status: 404 } }), { status: 404 });
    return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(last: "wordpress_publish_post" | "wordpress_trash_post") {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "wordpress_create_post", arguments: { title: "Hello", content: "<p>A first post.</p>" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", name: last, arguments: { postId: "1001" } }] }),
    replyExchange(MODELS.openai, { id: "03", text: last === "wordpress_publish_post" ? "The post is live." : "I could not do that." })
  ];
}

test("the agent drafts a post, and the approved publish reaches WordPress", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("wordpress_publish_post") }, () => withWordPress(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "The post is live.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["POST /wp-json/wp/v2/posts", "POST /wp-json/wp/v2/posts/1001"]);
  assert.deepEqual(calls[0]!.body, { title: "Hello", content: "<p>A first post.</p>", status: "draft" });
  assert.deepEqual(calls[1]!.body, { status: "publish" });
  assert.equal(calls[0]!.headers.Authorization, BASIC);
  assert.equal(calls[1]!.headers.Authorization, BASIC);

  const drafted = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(drafted.status, "draft");
  assert.equal(drafted.author, undefined, "fields outside the projection are not shown to the model");
  const published = JSON.parse(requests[2]!.view.toolResults[1]!.output);
  assert.equal(published.status, "publish");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(ENV.WORDPRESS_APP_PASSWORD), "the password does not reach the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: wordpress_create_post (high) yes",
    "approval: wordpress_publish_post (critical) yes",
    "wordpress_create_post: ok",
    "wordpress_publish_post: ok",
    "answer: The post is live."
  ]);
});

test("the trash tool is not offered, and a call to it never reaches WordPress", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("wordpress_trash_post") }, () => withWordPress(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["POST"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.ok(!requests[0]!.view.tools.includes("wordpress_trash_post"));
});

test("the model is offered the seven WordPress tools", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("wordpress_publish_post") }, () => withWordPress(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("wordpress_")).length, 7);
});

test("without the WordPress settings the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set WORDPRESS_SITE_URL/);
});
