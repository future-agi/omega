// The keyless test `omega hub check` runs: the answer streams, the cancel waits for the customer, an
// edited approval changes what runs, and a refusal keeps the order.
import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { messageToText, type Message } from "@omega/core";
import { cancelled } from "./agent.ts";
import { demo } from "./main.ts";
import { createShopServer } from "./server.ts";

test("the shop server constructs with a live streaming model and default retries", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("construction must not call the provider"));
  const previousEnv = process.env;
  try {
    // NODE_TEST_CONTEXT would force the scripted model. Use only the local model settings,
    // without a retry override or any credentials inherited from the host.
    process.env = {
      OMEGA_LIVE_MODEL: "openai-compatible:local-test",
      OMEGA_LIVE_BASE_URL: "http://localhost:11434/v1"
    };
    const server = createShopServer();
    assert.equal(server.listening, false);
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    process.env = previousEnv;
  }
});

test("the cancel runs only after the customer approves, with the edited refund", async () => {
  const { lines, approvals, cancel, refused } = await demo();
  assert.equal(approvals.length, 1);
  assert.deepEqual(cancelled, ["A-1042 store_credit"]);
  assert.ok(cancel.some((entry) => entry.event === "delta"));
  assert.match(lines.join("\n"), /is cancelled, and \$42\.00 is on its way as store credit/);
  assert.match(lines.join("\n"), /Order A-1043 stays as it is/);
  assert.ok(refused.some((entry) => entry.event === "approval"));
});

/** POST a body one byte at a time, so each character of more than one byte arrives in pieces. */
function postInBytes(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sending = request(url, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (piece) => (text += piece)).on("end", () => resolve({ status: response.statusCode ?? 0, text }));
    }).on("error", reject);
    for (const byte of Buffer.from(JSON.stringify(body))) sending.write(Buffer.of(byte));
    sending.end();
  });
}

test("a message that arrives in pieces keeps every character", async () => {
  const server = createShopServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const message = "Où est ma commande A-1043 ? 訂單在哪裡 🚚";
    assert.equal((await postInBytes(`${base}/chat`, { message, threadId: "pieces" })).status, 200);
    const { messages } = (await (await fetch(`${base}/threads/pieces`)).json()) as { messages: Message[] };
    assert.equal(messageToText(messages.find(({ role }) => role === "user")), message);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
