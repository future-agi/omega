// The Slack adapter's real code against a stand-in for the Slack Web API (platform-fake.ts), and the
// agent's model call against a recorded OpenAI reply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SLACK_PLATFORM, decodeSlackEvent } from "@omega/gateway";
import { withReplay } from "@omega/core/testing";
import { withPlatformApis } from "./platform-fake.ts";
import { main as output, RECORDED } from "./slack-output.ts";
import { main as requests } from "./slack-requests.ts";
import { main as signature } from "./slack-signature.ts";
import { createSlackWebhook } from "./slack.ts";

test("the URL check is echoed, the message is answered with chat.postMessage, the bot's own post ignored", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, calls } = await output();
  assert.deepEqual(result, {
    urlCheck: { status: 200, body: { challenge: "3eZbrw1aB" } },
    message: { status: 202, body: { ok: true, status: "accepted" } },
    botEcho: { status: 200, body: { ok: true, ignored: true } }
  });
  assert.deepEqual(calls.map((c) => [c.api, c.headers.authorization, c.body]), [
    ["chat.postMessage", "Bearer <redacted>", { channel: "D0C1", text: "Yes: order 88 left the warehouse this morning." }]
  ]);
  assert.equal(log.mock.calls.length, 4);
});

test("a stale or unsigned request gets 401, and a url_verification without a valid signature too", async () => {
  const { result } = await withReplay({ exchanges: [] }, () => withPlatformApis(async () => {
    const registry = createSlackWebhook("your-app-signing-secret", "xoxb-demo");
    return registry.handle({ platform: SLACK_PLATFORM, rawBody: '{"type":"url_verification","challenge":"x"}', header: () => undefined });
  }));
  assert.equal(result.result.status, 401);
  assert.equal(result.calls.length, 0);
});

test("the timestamp must be within SLACK_REPLAY_WINDOW_SEC of now, either way", async () => {
  assert.deepEqual(await signature(), { window: 300, onTime: true, atTheEdge: true, tooLate: false, tooEarly: false, otherBody: false });
});

test("decodeSlackEvent: im is a DM, channel a channel, anything else a group; thread_ts becomes the thread", () => {
  const event = (extra: object) => JSON.stringify({ type: "event_callback", event: { type: "message", channel: "C1", user: "U1", text: "hi", ...extra } });
  assert.equal(decodeSlackEvent(event({ channel_type: "im" }))!.source.chatType, "dm");
  assert.equal(decodeSlackEvent(event({ channel_type: "channel" }))!.source.chatType, "channel");
  assert.equal(decodeSlackEvent(event({ channel_type: "mpim" }))!.source.chatType, "group");
  assert.equal(decodeSlackEvent(event({ thread_ts: "1.2" }))!.source.threadId, "1.2");
  assert.equal(decodeSlackEvent(event({ subtype: "message_changed" })), undefined);
  assert.equal(decodeSlackEvent(JSON.stringify({ type: "app_rate_limited" })), undefined);
  assert.throws(() => decodeSlackEvent("not json"));
});

test("slack-requests.ts signs each request as Slack does, so all three pass the signature check", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, () => withPlatformApis(() => requests("s3cret", "xoxb-demo")));
  assert.deepEqual([result.result.urlCheck.status, result.result.message.status, result.result.botEcho.status], [200, 202, 200]);
});
