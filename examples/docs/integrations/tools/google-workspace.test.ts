// The Google Workspace tools with the model's turns replayed and Google answered by a recording
// stand-in for fetch, so the test needs no key, no Google account and no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.js";
import { draftReply, main } from "./google-workspace.js";

const TOKEN = "test-google-access-token";
process.env.GOOGLE_ACCESS_TOKEN = TOKEN;

interface Seen { readonly method: string; readonly url: string; readonly authorization: string | null; readonly body: string }

/** A stand-in for Google's REST APIs: records each request and answers from `answer`. */
function google(answer: (url: URL) => unknown) {
  const seen: Seen[] = [];
  const googleFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get("authorization");
    seen.push({ method: init?.method ?? "GET", url: url.href, authorization, body: String(init?.body ?? "") });
    return Response.json(answer(url));
  }) as typeof fetch;
  return { googleFetch, seen };
}

test("the agent searches Gmail with the read tools and answers", async (t) => {
  t.mock.method(console, "log", () => {});
  const { googleFetch, seen } = google((url) => url.pathname.endsWith("/messages")
    ? { messages: [{ id: "m1", threadId: "t1" }] }
    : { id: "m1", threadId: "t1", snippet: "The plan is ready for review.", payload: { headers: [
      { name: "From", value: "Alice <alice@example.com>" }, { name: "Subject", value: "Plan" }] } });
  const search = { query: "from:alice is:unread" };
  const { result, requests } = await withReplay({ exchanges: [
    replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "gmail_search_messages", arguments: search }] }),
    replyExchange(MODELS.openai, { text: "One unread message from Alice: the plan is ready.", id: "02" }),
  ] }, () => main(googleFetch));
  assert.equal(result.content, "One unread message from Alice: the plan is ready.");
  assert.deepEqual(requests[0]!.view.tools, ["gmail_search_messages", "gmail_get_message"]);
  assert.deepEqual(JSON.parse(requests[1]!.view.toolResults[0]!.output), {
    messages: [{ id: "m1", threadId: "t1", from: "Alice <alice@example.com>", subject: "Plan", snippet: "The plan is ready for review." }],
  });
  assert.equal(new URL(seen[0]!.url).searchParams.get("q"), "from:alice is:unread");
  assert.ok(seen.every((request) => request.authorization === `Bearer ${TOKEN}`));
  assert.ok(seen.every((request) => !request.url.includes(TOKEN)));
});

for (const approved of [false, true]) {
  test(`gmail_create_draft calls Gmail only when the handler approves (approved: ${approved})`, async () => {
    const { googleFetch, seen } = google(() => ({ id: "d1", message: { id: "m2", threadId: "t1" } }));
    const asked: string[] = [];
    const draft = { to: ["alice@example.com"], subject: "Re: Plan", body: "The plan looks good." };
    const { result, requests } = await withReplay({ exchanges: [
      replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "gmail_create_draft", arguments: draft }] }),
      replyExchange(MODELS.openai, { text: approved ? "The draft is ready." : "The draft was refused.", id: "02" }),
    ] }, () => draftReply((request) => {
      asked.push(`${request.toolName}:${request.risk}`);
      return { approved, reason: approved ? "user approved" : "user refused" };
    }, googleFetch));
    assert.deepEqual(asked, ["gmail_create_draft:high"]);
    assert.deepEqual(requests[0]!.view.tools, ["gmail_create_draft"]);
    assert.equal(result.toolResults[0]!.ok, approved);
    assert.deepEqual(seen.map((request) => `${request.method} ${request.url}`),
      approved ? ["POST https://gmail.googleapis.com/gmail/v1/users/me/drafts"] : []);
  });
}
