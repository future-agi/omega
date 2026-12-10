// Push: the config reaches the peer; a delivery with the registered token is accepted once, and a
// replay, a wrong token and another task's update are not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./push-notifications.ts";
import { main as output } from "./push-notifications-output.ts";

test("register a webhook and check deliveries", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { peer } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "registered: 1 config for task-1",
    "delivery:     202 ok=true (none)",
    "same again:   202 ok=false (duplicate_delivery)",
    "wrong token:  401 ok=false (token_mismatch)",
    "other task:   401 ok=false (unexpected_task_id, authentication_required)"
  ]);
  const set = peer.rpc().find((request) => request.rpcMethod === "tasks/pushNotificationConfig/set")!;
  assert.deepEqual(set.params.pushNotificationConfig, {
    id: "ops", url: "https://ops.example.com/a2a-push", token: "push-token-registered-with-the-peer"
  });
  assert.equal(typeof main, "function");
});
