// A body larger than one network chunk, full of three-byte characters: some character is split across
// two chunks. The servers must hand the registry the exact bytes the platform signed, and the exact text.
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { hmacSha256Hex, signHmacHeader } from "@omega/gateway";
import { markTestFetch, withReplay } from "@omega/core/testing";
import { eventually, withPlatformApis } from "./platform-fake.ts";
import { main as slackServer } from "./slack-server.ts";
import { main as telegramServer } from "./telegram-server.ts";
import { RECORDED as TELEGRAM_REPLY } from "./telegram-output.ts";
import { main as whatsAppServer } from "./whatsapp-server.ts";

const LONG_TEXT = `x${"€".repeat(70_000)}`; // 210,001 bytes of UTF-8
const url = (server: Server, platform: string) =>
  `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway/${platform}/webhook`;

/**
 * The registry answers 202 before the turn runs, so the model and platform calls come after the response.
 * Call inside `withPlatformApis`: records each URL that leaves for a platform host, so the test can wait for
 * the reply to be posted before it closes the server (as servers.test.ts does).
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

async function closing<T>(server: Server, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } finally {
    server.close();
  }
}

test("slack-server: a signed body with multi-byte characters across chunks still verifies", async () => {
  const secret = "your-app-signing-secret";
  const server = await slackServer({ PORT: "0", SLACK_SIGNING_SECRET: secret, SLACK_BOT_TOKEN: "xoxb-demo" });
  const body = JSON.stringify({ type: "url_verification", challenge: "3eZbrw1aB", note: LONG_TEXT });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await closing(server, () => fetch(url(server, "slack"), {
    method: "POST",
    body,
    headers: { "x-slack-request-timestamp": timestamp, "x-slack-signature": `v0=${hmacSha256Hex(secret, `v0:${timestamp}:${body}`)}` }
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { challenge: "3eZbrw1aB" });
});

test("whatsapp-server: a signed body with multi-byte characters across chunks still verifies", async () => {
  const secret = "your-app-secret";
  const server = await whatsAppServer({ PORT: "0", WHATSAPP_APP_SECRET: secret, WHATSAPP_VERIFY_TOKEN: "t", WHATSAPP_ACCESS_TOKEN: "a", WHATSAPP_PHONE_NUMBER_ID: "1" });
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ value: { statuses: [{ id: "wamid.S1", status: "read", note: LONG_TEXT }] } }] }] });
  const response = await closing(server, () => fetch(url(server, "whatsapp"), {
    method: "POST",
    body,
    headers: { "x-hub-signature-256": signHmacHeader(secret, body) }
  }));
  assert.notEqual(response.status, 401, "the signature matched the bytes");
  assert.equal(response.status, 200);
});

test("telegram-server: a long message with multi-byte characters reaches the agent intact", async () => {
  const update = { update_id: 2, message: { message_id: 18, from: { id: 42 }, chat: { id: 42, type: "private" }, text: LONG_TEXT } };
  const { result: { result: status }, requests } = await withReplay({ exchanges: TELEGRAM_REPLY }, () => withPlatformApis(async () => {
    const urls = tapPlatformCalls();
    const server = await telegramServer({ PORT: "0", TELEGRAM_BOT_TOKEN: "123456:demo-token", TELEGRAM_WEBHOOK_SECRET: "s3cret-token" });
    return closing(server, async () => {
      const { status } = await fetch(url(server, "telegram"), {
        method: "POST",
        body: JSON.stringify(update),
        headers: { "x-telegram-bot-api-secret-token": "s3cret-token" }
      });
      await eventually(() => urls.some((sent) => sent.endsWith("/sendMessage"))); // the turn ran and the reply left
      return status;
    });
  }));
  assert.equal(status, 202);
  const said = requests[0]?.view.messages.filter((m) => m.role === "user").map((m) => m.text).join("");
  assert.equal(said?.includes("�"), false, "no character was broken");
  assert.equal(said?.includes(LONG_TEXT), true);
});
