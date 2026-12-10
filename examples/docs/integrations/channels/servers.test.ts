// The three platform servers, started on a loopback port. Their own requests go to the server; the
// platform API calls go to the stand-ins of platform-fake.ts, and the model call to a recorded reply.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { hmacSha256Hex, signHmacHeader } from "@omega/gateway";
import { markTestFetch, withReplay } from "@omega/core/testing";
import { eventually, withPlatformApis } from "./platform-fake.ts";
import { main as slackServer } from "./slack-server.ts";
import { RECORDED as SLACK_REPLY } from "./slack-output.ts";
import { main as telegramServer } from "./telegram-server.ts";
import { RECORDED as TELEGRAM_REPLY } from "./telegram-output.ts";
import { main as whatsAppServer } from "./whatsapp-server.ts";
import { RECORDED as WHATSAPP_REPLY } from "./whatsapp-output.ts";

const base = (server: Server, platform: string) =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway/${platform}/webhook`;

async function closing<T>(server: Server, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } finally {
    server.close();
  }
}

/**
 * The registry answers 202 before the turn runs, so the platform API call comes after the response.
 * Call inside `withPlatformApis`: records the URL of each call that leaves for a platform host, so a
 * test can wait for the reply to be posted before it closes the server.
 */
function tapPlatformCalls(): string[] {
  const urls: string[] = [];
  const next = globalThis.fetch;
  globalThis.fetch = markTestFetch(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("http://127.0.0.1")) urls.push(url);
    return next(input, init);
  });
  return urls;
}
const sent = (urls: readonly string[], method: string) => urls.some((url) => url.endsWith(method));

test("telegram-server: a delivery with the secret token is answered through the Bot API; anything else is refused", async () => {
  const env = { PORT: "0", TELEGRAM_BOT_TOKEN: "123456:demo-token", TELEGRAM_WEBHOOK_SECRET: "s3cret-token" };
  const update = { update_id: 1, message: { message_id: 17, from: { id: 42 }, chat: { id: 42, type: "private" }, text: "Is order 88 shipped?" } };
  const { result: { result, calls } } = await withReplay({ exchanges: TELEGRAM_REPLY }, () => withPlatformApis(async () => {
    const urls = tapPlatformCalls();
    const server = await telegramServer(env);
    return closing(server, async () => {
      const url = base(server, "telegram");
      const post = (body: string, secret?: string) =>
        fetch(url, { method: "POST", body, headers: secret === undefined ? {} : { "x-telegram-bot-api-secret-token": secret } });
      const delivered = await post(JSON.stringify(update), "s3cret-token");
      await eventually(() => sent(urls, "/sendMessage"));
      return {
        delivered: [delivered.status, await delivered.json()],
        wrongSecret: (await post(JSON.stringify(update), "guess")).status,
        tooBig: (await post("x".repeat(1_000_001), "s3cret-token")).status,
        get: (await fetch(url)).status,
        elsewhere: (await fetch(url.replace("/telegram/", "/slack/"), { method: "POST", body: "{}" })).status
      };
    });
  }));
  assert.deepEqual(result.delivered, [202, { ok: true, status: "accepted" }]);
  assert.deepEqual([result.wrongSecret, result.tooBig, result.get, result.elsewhere], [401, 413, 404, 404]);
  assert.deepEqual(calls.map((c) => c.api), ["sendChatAction", "sendMessage"]);
});

test("telegram-server: without TELEGRAM_WEBHOOK_SECRET every delivery answers 503", async () => {
  const server = await telegramServer({ PORT: "0", TELEGRAM_BOT_TOKEN: "123456:demo-token" });
  const status = await closing(server, async () => (await fetch(base(server, "telegram"), { method: "POST", body: "{}" })).status);
  assert.equal(status, 503);
});

test("slack-server: the signed URL check is echoed and a signed message is answered with chat.postMessage", async () => {
  const secret = "your-app-signing-secret";
  const env = { PORT: "0", SLACK_SIGNING_SECRET: secret, SLACK_BOT_TOKEN: "xoxb-demo" };
  const signed = (body: string) => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    return { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${hmacSha256Hex(secret, `v0:${timestamp}:${body}`)}` };
  };
  const message = JSON.stringify({
    type: "event_callback",
    event: { type: "message", channel: "D0C1", channel_type: "im", user: "U024BE7LH", text: "Is order 88 shipped?", ts: "1758700001.000100" }
  });
  const check = JSON.stringify({ type: "url_verification", challenge: "3eZbrw1aB" });
  const { result: { result, calls } } = await withReplay({ exchanges: SLACK_REPLY }, () => withPlatformApis(async () => {
    const urls = tapPlatformCalls();
    const server = await slackServer(env);
    return closing(server, async () => {
      const url = base(server, "slack");
      const urlCheck = await fetch(url, { method: "POST", body: check, headers: signed(check) });
      const delivered = await fetch(url, { method: "POST", body: message, headers: signed(message) });
      await eventually(() => sent(urls, "/chat.postMessage"));
      const unsigned = await fetch(url, { method: "POST", body: message });
      return {
        urlCheck: [urlCheck.status, await urlCheck.json()],
        delivered: [delivered.status, await delivered.json()],
        unsigned: unsigned.status
      };
    });
  }));
  assert.deepEqual(result.urlCheck, [200, { challenge: "3eZbrw1aB" }]);
  assert.deepEqual(result.delivered, [202, { ok: true, status: "accepted" }]);
  assert.equal(result.unsigned, 401);
  assert.deepEqual(calls.map((c) => c.api), ["chat.postMessage"]);
});

test("whatsapp-server: the GET handshake echoes the challenge as text; a signed POST is answered through the Cloud API", async () => {
  const env = {
    PORT: "0",
    WHATSAPP_APP_SECRET: "your-app-secret",
    WHATSAPP_VERIFY_TOKEN: "your-verify-token",
    WHATSAPP_ACCESS_TOKEN: "EAAG-demo",
    WHATSAPP_PHONE_NUMBER_ID: "106540352242922"
  };
  const payload = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ value: {
      contacts: [{ wa_id: "15550100", profile: { name: "Ana" } }],
      messages: [{ from: "15550100", id: "wamid.A1", type: "text", text: { body: "Is order 88 shipped?" } }]
    } }] }]
  });
  const { result: { result, calls } } = await withReplay({ exchanges: WHATSAPP_REPLY }, () => withPlatformApis(async () => {
    const urls = tapPlatformCalls();
    const server = await whatsAppServer(env);
    return closing(server, async () => {
      const url = base(server, "whatsapp");
      const handshake = (token: string) =>
        fetch(`${url}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=1158201444`);
      const good = await handshake("your-verify-token");
      const bad = await handshake("guess");
      const delivered = await fetch(url, {
        method: "POST",
        body: payload,
        headers: { "x-hub-signature-256": signHmacHeader(env.WHATSAPP_APP_SECRET, payload) }
      });
      await eventually(() => sent(urls, "/messages"));
      return {
        good: [good.status, good.headers.get("content-type"), await good.text()],
        bad: bad.status,
        delivered: [delivered.status, await delivered.json()],
        put: (await fetch(url, { method: "PUT", body: "{}" })).status
      };
    });
  }));
  assert.deepEqual(result.good, [200, "text/plain", "1158201444"]);
  assert.equal(result.bad, 403);
  assert.deepEqual(result.delivered, [202, { ok: true, status: "accepted" }]);
  assert.equal(result.put, 405);
  assert.deepEqual(calls.map((c) => c.api), ["messages"]);
});
