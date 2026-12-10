// The LinkedIn agent: the model drafts a post and asks to publish it as the member, approveTool approves it, and
// the connector looks up the member, then publishes with the token in its header and the version headers set. A
// post as an organization is refused before any request leaves. LinkedIn's answers are served by a stand-in fetch
// in LinkedIn's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./linkedin.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "fixture-linkedin-token";
const ENV = { LINKEDIN_ACCESS_TOKEN: FIXTURE_TOKEN };
const POST_TEXT = "Omega Studio 2.0 is out today: faster runs, clearer traces and approvals built in.";

interface LinkedInCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

/** Answer requests to api.linkedin.com for the length of `run`; pass the rest on. */
async function withLinkedIn<T>(run: () => Promise<T>): Promise<{ result: T; calls: LinkedInCall[] }> {
  const calls: LinkedInCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.linkedin.com") return previous(input, init);
    const method = init?.method ?? "GET";
    calls.push({ method, url, headers: { ...(init?.headers as Record<string, string>) }, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    if (method === "GET" && url.pathname === "/v2/userinfo") {
      return new Response(JSON.stringify({ sub: "fixture_member_1", name: "Ada Lovelace", email: "ada@example.com" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (method === "POST" && url.pathname === "/rest/posts") {
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:7001" } });
    }
    return new Response(JSON.stringify({ status: 404, code: "RESOURCE_NOT_FOUND", message: "no" }), { status: 404 });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(author: "me" | "organization") {
  const post = author === "me"
    ? { author, text: POST_TEXT }
    : { author, organizationId: "2001", text: POST_TEXT };
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "linkedin_create_post", arguments: post }] }),
    replyExchange(MODELS.openai, { id: "02", text: author === "me" ? "Published the launch post as you: urn:li:share:7001." : "Posting as an organization needs a person to approve it." })
  ];
}

test("the approved post is published as the member after the member lookup", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns("me") }, () => withLinkedIn(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Published the launch post as you: urn:li:share:7001.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), ["GET /v2/userinfo", "POST /rest/posts"]);
  for (const call of calls) assert.equal(call.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.match(calls[1]!.headers["LinkedIn-Version"]!, /^\d{6}$/);
  assert.equal(calls[1]!.headers["X-Restli-Protocol-Version"], "2.0.0");
  assert.deepEqual(calls[1]!.body, {
    author: "urn:li:person:fixture_member_1",
    commentary: POST_TEXT,
    visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false
  });

  const created = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(created.id, "urn:li:share:7001");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: linkedin_create_post (critical) yes",
    "linkedin_create_post: ok",
    "answer: Published the launch post as you: urn:li:share:7001."
  ]);
});

test("a post as an organization is refused and never reaches LinkedIn", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns("organization") }, () => withLinkedIn(() => main(ENV)));

  assert.deepEqual(run.calls, []);
  assert.equal(run.result.toolResults[0]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 2), [
    "approval: linkedin_create_post (critical) no",
    "linkedin_create_post: refused"
  ]);
});

test("the model is offered the read and write tools and no delete tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns("me") }, () => withLinkedIn(() => main(ENV)));
  const offered = requests[0]!.view.tools.filter((name) => name.startsWith("linkedin_"));
  assert.equal(offered.length, 6);
  assert.ok(!offered.includes("linkedin_delete_post"));
});

test("without LINKEDIN_ACCESS_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set LINKEDIN_ACCESS_TOKEN/);
});
