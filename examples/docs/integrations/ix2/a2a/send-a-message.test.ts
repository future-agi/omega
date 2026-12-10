// The minimal example: the card is fetched once without the headers, the message goes to the URL the
// card names, and enforce refuses before sending when the card's security is not satisfied.
import assert from "node:assert/strict";
import { test } from "node:test";
import { A2AClientError } from "@omega/core";
import { startPeer } from "./peer.ts";
import { main } from "./send-a-message.ts";
import { main as output } from "./send-a-message-output.ts";

test("send one message and read the task's answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { exchange, peer } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "task-1 completed: 250 USD = 230.00 EUR at 0.92",
    "peer: fx-desk, endpoint a2a:fx-desk"
  ]);
  assert.deepEqual(peer.requests.map((request) => `${request.method} ${request.path}`), ["GET /.well-known/agent.json", "POST /a2a"]);
  assert.equal(peer.requests[0]!.headers.authorization, undefined, "the card fetch carries no endpoint headers");
  assert.equal(peer.requests[1]!.headers.authorization, "Bearer fx-token", "the endpoint request carries them");
  assert.equal(peer.rpc()[0]!.params.message.parts[0].text, "250 USD to EUR");
  assert.equal(exchange.request.method, "message/send");
  assert.equal(exchange.authPolicy?.ok, true);
});

test("enforce refuses before anything is sent; a wrong token reaches the peer and fails", async (t) => {
  t.mock.method(console, "log", () => {});
  const peer = await startPeer({ token: "fx-token" });
  try {
    await assert.rejects(() => main(peer.cardUrl, undefined), (error: unknown) => {
      assert.ok(error instanceof A2AClientError);
      assert.match(error.message, /^A2A auth policy rejected message\/send: /);
      return true;
    });
    assert.equal(peer.rpc().length, 0, "no JSON-RPC request was sent");
    // enforce checks that a credential of the declared kind is present, not that it is valid.
    await assert.rejects(() => main(peer.cardUrl, "wrong"), /A2A message\/send failed with HTTP 401\./);
    assert.equal(peer.rpc().length, 1);
  } finally {
    await peer.close();
  }
});
