// The Microsoft 365 tools with the model's turns replayed and Microsoft Graph answered by a recording
// stand-in for fetch, so the test needs no key, no Microsoft account and no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.js";
import { main, scheduleReview } from "./microsoft-365.js";

const TOKEN = "test-graph-access-token";
process.env.GRAPH_ACCESS_TOKEN = TOKEN;

interface Seen { readonly method: string; readonly url: string; readonly authorization: string | null; readonly body: string }

/** A stand-in for Microsoft Graph: records each request and answers from `answer`. */
function graph(answer: (url: URL) => unknown) {
  const seen: Seen[] = [];
  const graphFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get("authorization");
    seen.push({ method: init?.method ?? "GET", url: url.href, authorization, body: String(init?.body ?? "") });
    return Response.json(answer(url));
  }) as typeof fetch;
  return { graphFetch, seen };
}

test("the agent searches Outlook with the read tools and answers", async (t) => {
  t.mock.method(console, "log", () => {});
  const { graphFetch, seen } = graph(() => ({ value: [{
    id: "m1", subject: "Plan", from: { emailAddress: { name: "Alice", address: "alice@example.com" } }, bodyPreview: "The plan is ready for review.",
  }] }));
  const search = { query: "from:alice", maxResults: 5 };
  const { result, requests } = await withReplay({ exchanges: [
    replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "outlook_search_messages", arguments: search }] }),
    replyExchange(MODELS.openai, { text: "One unread message from Alice: the plan is ready.", id: "02" }),
  ] }, () => main(graphFetch));
  assert.equal(result.content, "One unread message from Alice: the plan is ready.");
  assert.deepEqual(requests[0]!.view.tools, ["outlook_search_messages", "outlook_get_message"]);
  assert.deepEqual(JSON.parse(requests[1]!.view.toolResults[0]!.output), {
    messages: [{ id: "m1", subject: "Plan", from: "Alice <alice@example.com>", bodyPreview: "The plan is ready for review." }],
  });
  assert.equal(new URL(seen[0]!.url).searchParams.get("$search"), "\"from:alice\"");
  assert.ok(seen.every((request) => request.authorization === `Bearer ${TOKEN}`));
  assert.ok(seen.every((request) => !request.url.includes(TOKEN)));
});

for (const approved of [false, true]) {
  test(`calendar_create_event calls Graph only when the handler approves (approved: ${approved})`, async () => {
    const { graphFetch, seen } = graph(() => ({ id: "e1", webLink: "https://outlook.example/e1" }));
    const asked: string[] = [];
    const event = { subject: "Design review", start: "2026-03-02T15:00:00", end: "2026-03-02T16:00:00" };
    const { result, requests } = await withReplay({ exchanges: [
      replyExchange(MODELS.openai, { toolCalls: [{ id: "call_1", name: "calendar_create_event", arguments: event }] }),
      replyExchange(MODELS.openai, { text: approved ? "The review is booked." : "The booking was refused.", id: "02" }),
    ] }, () => scheduleReview((request) => {
      asked.push(`${request.toolName}:${request.risk}`);
      return { approved, reason: approved ? "user approved" : "user refused" };
    }, graphFetch));
    assert.deepEqual(asked, ["calendar_create_event:high"]);
    assert.deepEqual(requests[0]!.view.tools, ["calendar_create_event"]);
    assert.equal(result.toolResults[0]!.ok, approved);
    assert.deepEqual(seen.map((request) => `${request.method} ${request.url}`),
      approved ? ["POST https://graph.microsoft.com/v1.0/me/events"] : []);
  });
}
