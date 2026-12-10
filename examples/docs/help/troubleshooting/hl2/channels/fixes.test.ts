// Each fix on the Channels and gateway page, run: the failure is gone, and the fix does what the page says.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createGatewayRunner, ECHO_PLATFORM, signTimestampedRequest } from "@omega/gateway";
import { webhookServer } from "./fix-raw-body.ts";
import { supportRunner } from "./fix-runner.ts";
import { webhooksFor } from "./fix-secret.ts";
import { registry } from "./what-you-see.ts";

const SECRET = "a-long-random-secret-of-at-least-32-chars";

test("fix-raw-body: a delivery signed over its exact bytes reaches the brain through a real server", async (t) => {
  const server = webhookServer(registry({ secret: SECRET })).listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway/echo/webhook`;
  const raw = '{ "chatId": "cust-1", "text": "Charged twice.", "messageId": "m1" }';
  const response = await fetch(url, { method: "POST", headers: signTimestampedRequest(SECRET, raw), body: raw });
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { reply: string }).reply, "Refund issued for INV-2207.");
});

test("fix-secret: a registered platform with a secret is configured; a missing secret stops the start", (t) => {
  const runner = createGatewayRunner({ brain: { runTurn: async () => "ok" } });
  process.env.GATEWAY_WEBHOOK_SECRET = SECRET;
  t.after(() => delete process.env.GATEWAY_WEBHOOK_SECRET);
  assert.equal(webhooksFor(runner).configured(ECHO_PLATFORM), true);
  delete process.env.GATEWAY_WEBHOOK_SECRET;
  assert.throws(() => webhooksFor(runner), /Set GATEWAY_WEBHOOK_SECRET/);
});

test("fix-runner: an allowed sender gets an answer, a stranger is logged, and a failed turn is logged", async () => {
  const lines: string[] = [];
  const answering = supportRunner({ runTurn: async () => "On it." }, (line) => lines.push(line));
  const event = (userId: string, messageId: string) => ({
    source: { platform: ECHO_PLATFORM, chatId: userId, chatType: "dm" as const, userId },
    text: "Charged twice.",
    messageId
  });
  assert.equal((await answering.handle(event("cust-1", "m1"))).reply, "On it.");
  assert.equal((await answering.handle(event("c-9", "m2"))).status, "denied");
  const failing = supportRunner({ runTurn: async () => { throw new Error("orders database is down"); } }, (line) => lines.push(line));
  await failing.handle(event("cust-2", "m3"));
  assert.deepEqual(lines, ["denied echo user c-9", "turn failed for cust-2: orders database is down"]);
});
