// Tests for "Put an agent in Slack or WhatsApp": the handshakes, one message per platform and where
// its answer goes, the refusals, deliveries that carry no message, an unconfigured platform, and a
// callback that throws.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { SLACK_SIGNATURE_HEADER, SLACK_TIMESTAMP_HEADER, WHATSAPP_SIGNATURE_HEADER, hmacSha256Hex, signHmacHeader } from "@omega/gateway";
import { withReplay } from "@omega/core/testing";
import { installPlatformFake } from "./fake-platforms.ts";
import { ENV, SLACK_REPLY, WHATSAPP_REPLY, main as check } from "./put-an-agent-in-slack-or-whatsapp-check.ts";
import { createChannelServer, createChannels, main } from "./put-an-agent-in-slack-or-whatsapp.ts";

async function serve(registry: ReturnType<typeof createChannels>) {
  const server = createChannelServer(registry);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const signedSlack = (secret: string, payload: unknown) => {
  const ts = String(Math.floor(Date.now() / 1000));
  return {
    [SLACK_TIMESTAMP_HEADER]: ts,
    [SLACK_SIGNATURE_HEADER]: `v0=${hmacSha256Hex(secret, `v0:${ts}:${JSON.stringify(payload)}`)}`
  };
};

test("check: each platform's handshake, message, retry and refusals get the right answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { got, calls, requests, lines } = await check();
  const status = Object.fromEntries(got.map(([name, line]) => [name, Number(line.split(" ")[0])]));
  assert.deepEqual(status, {
    "slack handshake": 200,
    "slack message": 202,
    "slack retry": 202,
    "slack stranger": 202,
    "slack 10 min old": 401,
    "whatsapp handshake": 200,
    "whatsapp bad token": 403,
    "whatsapp message": 202,
    "whatsapp bad sig": 401
  });
  assert.equal(got[5]![1], "200 1158201444", "Meta's challenge comes back as plain text");
  assert.equal(requests.length, 2, "only the two allowed, new, signed messages reached the model");
  assert.deepEqual(calls.map((call) => [call.host, call.method, call.authorization]), [
    ["slack.com", "chat.postMessage", `Bearer ${ENV.SLACK_BOT_TOKEN}`],
    ["graph.facebook.com", "messages", `Bearer ${ENV.WHATSAPP_ACCESS_TOKEN}`]
  ]);
  assert.deepEqual(calls[0]!.body, { channel: "D-U0ALICE", text: SLACK_REPLY });
  assert.equal((calls[1]!.body as { text: { body: string } }).text.body, WHATSAPP_REPLY);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("deliveries with no message in them are acknowledged and ignored", async () => {
  await withReplay({ exchanges: [] }, async () => {
    const platforms = installPlatformFake();
    const { base, close } = await serve(createChannels(ENV));
    try {
      const botEcho = { type: "event_callback", event: { type: "message", channel: "D1", user: "U0BOT", bot_id: "B1", text: "On it", ts: "1.1" } };
      const receipt = { entry: [{ changes: [{ value: { statuses: [{ id: "wamid.out-1", status: "delivered" }] } }] }] };
      const slack = await fetch(`${base}/gateway/slack/webhook`, { method: "POST", headers: signedSlack(ENV.SLACK_SIGNING_SECRET, botEcho), body: JSON.stringify(botEcho) });
      const whatsapp = await fetch(`${base}/gateway/whatsapp/webhook`, {
        method: "POST",
        headers: { [WHATSAPP_SIGNATURE_HEADER]: signHmacHeader(ENV.WHATSAPP_APP_SECRET, JSON.stringify(receipt)) },
        body: JSON.stringify(receipt)
      });
      assert.deepEqual([slack.status, await slack.json()], [200, { ok: true, ignored: true }]);
      assert.deepEqual([whatsapp.status, await whatsapp.json()], [200, { ok: true, ignored: true }]);
      assert.equal(platforms.calls.length, 0);
    } finally {
      platforms.restore();
      await close();
    }
  });
});

test("a platform with no secret or verify token configured refuses everything", async () => {
  await withReplay({ exchanges: [] }, async () => {
    const { base, close } = await serve(createChannels({}));
    try {
      const payload = { type: "url_verification", challenge: "x" };
      const slack = await fetch(`${base}/gateway/slack/webhook`, { method: "POST", headers: signedSlack("", payload), body: JSON.stringify(payload) });
      assert.equal(slack.status, 503);
      const verify = await fetch(`${base}/gateway/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=&hub.challenge=1`);
      assert.equal(verify.status, 403);
      assert.equal((await fetch(`${base}/gateway/sms/webhook`, { method: "POST", body: "{}" })).status, 404);
    } finally {
      await close();
    }
  });
});

test("a callback that throws is answered 202, then logged on the server with the platform and the reason, never the text", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const broken = { has: () => { throw new Error("user directory unreachable"); } } as unknown as Set<string>;
  await withReplay({ exchanges: [] }, async () => {
    const registry = createChannels(ENV, broken);
    const { base, close } = await serve(registry);
    try {
      const message = { type: "event_callback", event: { type: "message", channel_type: "im", channel: "D1", user: "U0ALICE", text: "hi", ts: "2.2" } };
      const response = await fetch(`${base}/gateway/slack/webhook`, { method: "POST", headers: signedSlack(ENV.SLACK_SIGNING_SECRET, message), body: JSON.stringify(message) });
      assert.deepEqual([response.status, await response.json()], [202, { ok: true, status: "accepted" }]);
      await registry.settled(); // the turn failed after the 202
      const line = String(logged.mock.calls[0]!.arguments[0]);
      assert.match(line, /slack: background delivery failed: user directory unreachable/);
      assert.doesNotMatch(line, /\bhi\b/);
    } finally {
      await close();
    }
  });
});

test("main() reads the environment and listens on PORT", async () => {
  const server = await main({ ...ENV, PORT: "0" });
  try {
    const port = (server.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/gateway/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${ENV.WHATSAPP_VERIFY_TOKEN}&hub.challenge=42`);
    assert.deepEqual([response.status, await response.text()], [200, "42"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
