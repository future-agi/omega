// The Bitbucket agent: the model lists the open pull requests, asks to comment on the first, approveTool
// approves the comment, and it reaches Bitbucket with the token in its header. An attempt to decline a pull
// request is refused before any request leaves. Bitbucket's answers are served by a stand-in fetch in
// Bitbucket's own response format; the model's turns are replayed in OpenAI's wire format.
import assert from "node:assert/strict";
import { test } from "node:test";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./bitbucket.ts";

// A plainly fake token for the fixture; the tools only pass it through.
const FIXTURE_TOKEN = "bitbucket-fixture-token";
const ENV = { BITBUCKET_TOKEN: FIXTURE_TOKEN };
const REPO = "/2.0/repositories/acme/widgets";

interface BitbucketCall {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

const BITBUCKET_REPLIES: Record<string, unknown> = {
  [`GET ${REPO}/pullrequests`]: {
    values: [{
      id: 1001, title: "Add widget", state: "OPEN", author: { display_name: "Ada", uuid: "{ada}" },
      source: { branch: { name: "feature" } }, destination: { branch: { name: "main" } }, links: { self: { href: "https://example.invalid" } }
    }]
  },
  [`POST ${REPO}/pullrequests/1001/comments`]: { id: 55, created_on: "2026-01-03T00:00:00Z" },
  [`POST ${REPO}/pullrequests/1001/decline`]: { id: 1001, state: "DECLINED" }
};

/** Answer requests to api.bitbucket.org from BITBUCKET_REPLIES for the length of `run`; pass the rest on. */
async function withBitbucket<T>(run: () => Promise<T>): Promise<{ result: T; calls: BitbucketCall[] }> {
  const calls: BitbucketCall[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "api.bitbucket.org") return previous(input, init);
    const headers = { ...(init?.headers as Record<string, string>) };
    calls.push({ method: init?.method ?? "GET", url, headers, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const reply = BITBUCKET_REPLIES[`${init?.method ?? "GET"} ${url.pathname}`];
    return reply === undefined
      ? new Response(JSON.stringify({ type: "error", error: { message: "not found" } }), { status: 404 })
      : new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = previous;
  }
}

function turns(second: { name: string; arguments: Record<string, unknown> }, answer: string) {
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "c1", name: "bitbucket_list_pull_requests", arguments: { workspace: "acme", repoSlug: "widgets", state: "OPEN" } }] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [{ id: "c2", ...second }] }),
    replyExchange(MODELS.openai, { id: "03", text: answer })
  ];
}

const COMMENT = {
  name: "bitbucket_comment_pull_request",
  arguments: { workspace: "acme", repoSlug: "widgets", id: "1001", body: "We are reviewing this today." }
};
const DECLINE = { name: "bitbucket_decline_pull_request", arguments: { workspace: "acme", repoSlug: "widgets", id: "1001" } };

test("the agent lists the open pull requests, and the approved comment reaches Bitbucket", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: turns(COMMENT, "Commented on pull request 1001.") }, () => withBitbucket(() => main(ENV)));
  const { result, calls } = run;

  assert.equal(result.content, "Commented on pull request 1001.");
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url.pathname}`), [`GET ${REPO}/pullrequests`, `POST ${REPO}/pullrequests/1001/comments`]);
  assert.equal(calls[0]!.url.searchParams.get("state"), "OPEN");
  assert.equal(calls[0]!.headers.Authorization, `Bearer ${FIXTURE_TOKEN}`);
  assert.deepEqual(calls[1]!.body, { content: { raw: "We are reviewing this today." } });

  const listed = JSON.parse(requests[1]!.view.toolResults[0]!.output);
  assert.equal(listed.values[0].title, "Add widget");
  assert.equal(listed.values[0].author, "Ada");
  assert.ok(!JSON.stringify(listed).includes("uuid"), "vendor metadata is not shown to the model");
  assert.ok(!JSON.stringify(requests.map((r) => r.view)).includes(FIXTURE_TOKEN), "the token never reaches the model");

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval: bitbucket_comment_pull_request (high) yes",
    "bitbucket_list_pull_requests: ok",
    "bitbucket_comment_pull_request: ok",
    "answer: Commented on pull request 1001."
  ]);
});

test("declining a pull request is refused and never reaches Bitbucket", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run } = await withReplay({ exchanges: turns(DECLINE, "Declining needs a person.") }, () => withBitbucket(() => main(ENV)));

  assert.deepEqual(run.calls.map((c) => c.method), ["GET"]);
  assert.equal(run.result.toolResults[1]!.ok, false);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]).slice(0, 3), [
    "approval: bitbucket_decline_pull_request (critical) no",
    "bitbucket_list_pull_requests: ok",
    "bitbucket_decline_pull_request: refused"
  ]);
});

test("the model is offered every Bitbucket tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: turns(COMMENT, "Done.") }, () => withBitbucket(() => main(ENV)));
  assert.equal(requests[0]!.view.tools.filter((name) => name.startsWith("bitbucket_")).length, 9);
});

test("without BITBUCKET_TOKEN the example stops before building the tools", async () => {
  await assert.rejects(main({}), /Set BITBUCKET_TOKEN/);
});
