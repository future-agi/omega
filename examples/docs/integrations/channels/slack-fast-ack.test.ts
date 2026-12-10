// The acknowledge-first server: the 200 reaches Slack while the reply is still being posted, and a
// redelivered event is acknowledged again but answered once.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { hmacSha256Hex } from "@omega/gateway";
import { withReplay } from "@omega/core/testing";
import { withPlatformApis } from "./platform-fake.ts";
import { main } from "./slack-fast-ack.ts";
import { RECORDED as SLACK_REPLY } from "./slack-output.ts";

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

test("Slack gets its 200 before the reply is posted; a redelivery is acknowledged and not answered again", async () => {
  let release!: () => void;
  const replyHeld = new Promise<void>((resolve) => { release = resolve; });
  let replyAnswered = false;
  const hold = async (call: { api: string }) => {
    if (call.api !== "chat.postMessage") return;
    await Promise.race([replyHeld, sleep(1_000)]);
    replyAnswered = true;
  };
  const { result: { result, calls } } = await withReplay({ exchanges: SLACK_REPLY }, () => withPlatformApis(async () => {
    const { server, settled } = await main(env);
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/gateway/slack/webhook`;
      const first = await fetch(url, { method: "POST", body: message, headers: signed(message) });
      const answeredAtAck = replyAnswered;
      release();
      await settled();
      const again = await fetch(url, { method: "POST", body: message, headers: signed(message) });
      await settled();
      const unsigned = await fetch(url, { method: "POST", body: message });
      const check = JSON.stringify({ type: "url_verification", challenge: "3eZbrw1aB" });
      const urlCheck = await fetch(url, { method: "POST", body: check, headers: signed(check) });
      return {
        first: first.status,
        answeredAtAck,
        again: again.status,
        unsigned: unsigned.status,
        urlCheck: [urlCheck.status, await urlCheck.json()]
      };
    } finally {
      server.close();
    }
  }, { hold }));
  assert.equal(result.first, 200);
  assert.equal(result.answeredAtAck, false, "the acknowledgement did not wait for the reply");
  assert.equal(result.again, 200);
  assert.deepEqual(calls.filter((c) => c.api === "chat.postMessage").map((c) => c.body.text), ["Yes: order 88 left the warehouse this morning."]);
  assert.equal(result.unsigned, 401);
  assert.deepEqual(result.urlCheck, [200, { challenge: "3eZbrw1aB" }]);
});
