// omega a2a against the stand-in: the card URL, the auth profile, a send refused before anything is
// sent, a send, a task lookup, a refused cancel and push payload checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli-flow.ts";
import { main as output } from "./cli-flow-output.ts";
import { startPeer } from "./peer.ts";

test("the command-line flow", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { sent, peer } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "card-url: <peer>/.well-known/agent-card.json",
    "auth-profile: exit 1 without a token, 0 with it",
    "send without a token, enforce: exit 1; requests sent: 0",
    "send: exit 0, task-1 completed: 100 USD = 79.00 GBP at 0.79",
    "task get: exit 0, completed",
    "task cancel: exit 1",
    "push verify-payload: exit 0 with the token, 1 without"
  ]);
  assert.equal(sent.json.request.method, "message/send");
  assert.equal(peer.rpc()[0]!.headers.authorization, "Bearer fx-token");
  assert.equal(typeof main, "function");
  assert.equal(typeof startPeer, "function");
});
