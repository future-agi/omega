// The Slack example under wire replay: the model's replies are recorded in OpenAI's wire format, and
// Slack's answers in the Slack Web API's format, served to the real connector code with no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createSlackTools, runAgent } from "@omega/core";
import { markTestFetch, replyExchange, withReplay, type ReplayExchange } from "@omega/core/testing";
import { MODELS } from "../../_shared/models.ts";
import { main } from "./slack.ts";

const DIGEST = "Ops today: deploy 412 shipped; the queue alert cleared at 14:05.";
const ENV = { SLACK_BOT_TOKEN: "xoxb-placeholder-token" };

const SLACK_TOOLS = [
  "slack_list_channels", "slack_channel_history", "slack_thread_replies", "slack_user_info",
  "slack_search_messages", "slack_post_message", "slack_reply_in_thread", "slack_add_reaction"
];

const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", toolCalls: [
    { id: "call_01", name: "slack_channel_history", arguments: { channel: "C0OPS", limit: 20 } }
  ] }, { tools: SLACK_TOOLS }),
  replyExchange(MODELS.openai, { id: "02", toolCalls: [
    { id: "call_02", name: "slack_post_message", arguments: { channel: "C0OPS", text: DIGEST } }
  ] }, { toolResultIncludes: ["deploy 412 shipped"] }),
  replyExchange(MODELS.openai, { id: "03", text: "Posted the digest to C0OPS." })
];

const HISTORY = {
  ok: true, has_more: false,
  messages: [
    { ts: "1763460000.000200", user: "U02", text: "queue alert cleared at 14:05" },
    { ts: "1763450000.000100", user: "U01", text: "deploy 412 shipped", reactions: [{ name: "tada", count: 2 }] }
  ]
};

interface SlackRequest { readonly method: string; readonly path: string; readonly authorization: string | null; readonly body: unknown }

/** Answers slack.com from recorded Slack Web API responses and records each request; other hosts go to `previous`. */
async function withSlack<T>(run: () => Promise<T>): Promise<{ result: T; requests: SlackRequest[] }> {
  const requests: SlackRequest[] = [];
  const previous = globalThis.fetch;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "slack.com") return previous(input, init);
    const headers = new Headers(init?.headers);
    requests.push({ method: init?.method ?? "GET", path: url.pathname, authorization: headers.get("authorization"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    const answer = url.pathname === "/api/conversations.history" ? HISTORY : { ok: true, channel: "C0OPS", ts: "1763470000.000300" };
    return new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  try { return { result: await run(), requests }; } finally { globalThis.fetch = previous; }
}

test("the agent reads the channel, asks approval for the post, and posts the digest", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests: modelRequests } = await withReplay({ exchanges: RECORDED }, () => withSlack(() => main(ENV)));
  const { result, requests } = run;

  assert.equal(result.content, "Posted the digest to C0OPS.");
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), ["GET /api/conversations.history", "POST /api/chat.postMessage"]);
  for (const request of requests) assert.equal(request.authorization, `Bearer ${ENV.SLACK_BOT_TOKEN}`);
  assert.deepEqual(requests[1]!.body, { channel: "C0OPS", text: DIGEST });

  const seen = JSON.parse(modelRequests[1]!.view.toolResults[0]!.output);
  assert.deepEqual(seen.messages.map((m: { text: string }) => m.text), ["queue alert cleared at 14:05", "deploy 412 shipped"]);
  assert.ok(!modelRequests[1]!.view.toolResults[0]!.output.includes(ENV.SLACK_BOT_TOKEN));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approval asked: slack_post_message (high)",
    "slack_channel_history: ok",
    "slack_post_message: ok",
    "answer: Posted the digest to C0OPS."
  ]);
});

test("without an approval handler the post is refused and Slack receives only the read", async () => {
  const { result: run } = await withReplay({ exchanges: RECORDED.slice(0, 2).concat(
    replyExchange(MODELS.openai, { id: "03", text: "I could not post the digest." })) }, () => withSlack(() => runAgent(
    { name: "Ops digest", instructions: "Read the channel, then post a digest.", model: MODELS.openai,
      tools: createSlackTools({ token: ENV.SLACK_BOT_TOKEN }) },
    "Post a digest of today's messages in channel C0OPS."
  )));
  assert.deepEqual(run.requests.map((r) => r.path), ["/api/conversations.history"]);
  const post = run.result.toolResults.find((call) => call.name === "slack_post_message");
  assert.equal(post?.ok, false);
  assert.equal(post?.error, "Tool approval is required, but no approval handler is configured.");
});
