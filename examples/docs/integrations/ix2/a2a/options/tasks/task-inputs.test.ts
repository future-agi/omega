// The params each task and push-config call sends, and the id a push-config delete requires.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./task-inputs.ts";
import { main as output } from "./task-inputs-output.ts";

test("task query and push config inputs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { peer } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    'get          {"id":"task-1","contextId":"ctx-task-1","historyLength":1}',
    'cancel       {"id":"task-2","metadata":{"reason":"trip cancelled"}}',
    'push set     {"taskId":"task-1","pushNotificationConfig":{"id":"ops","url":"https://ops.example.com/a2a-push","token":"push-token"}}',
    'push get     {"id":"task-1","pushNotificationConfigId":"ops"}',
    'push list    {"id":"task-1"}',
    "push delete  A2A push notification config deletion requires pushNotificationConfigId.",
    'push delete  {"id":"task-1","pushNotificationConfigId":"ops"}'
  ]);
  assert.equal(peer.rpc().filter((request) => request.rpcMethod === "tasks/pushNotificationConfig/delete").length, 1);
  assert.equal(typeof main, "function");
});
