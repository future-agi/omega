// Each check of verifyA2APushNotification, whether the delivery was authenticated (required by
// default; requireAuthentication: false opts out), and the interaction trace of an accepted delivery.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./push-verify.ts";

test("push verification input", (t) => {
  const log = t.mock.method(console, "log", () => {});
  main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "token              202 auth yes task         none",
    "auth scheme        202 auth yes statusUpdate none",
    "wrong context      401 auth no  task         unexpected_task_id, authentication_required",
    "expected ids only  401 auth no  task         unexpected_task_id, authentication_required",
    "no credentials     401 auth no  task         authentication_required",
    "scheme, no secret  401 auth no  task         authentication_unconfigured",
    "opted out          202 auth no  task         none",
    "replayed           202 auth yes task         duplicate_delivery",
    "two payloads       401 auth no  -            payload_invalid, authentication_required",
    "trace trip-42: agent.task.delegated, agent.task.completed"
  ]);
});
