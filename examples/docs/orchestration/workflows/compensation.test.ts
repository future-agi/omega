// A failed charge reaches its onError handler once, after both attempts, and the refund step runs. A paid order skips the refund.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./compensation.ts";

test("the failed charge is handled once and the refund runs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { run, calls } = await main();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'succeeded: {"refunded":"A-1042"}'
  ]);
  assert.equal(calls.charge, 2); // both attempts ran before the handler
  assert.equal(calls.handler, 1);
  assert.deepEqual(calls.refund, ["A-1042"]); // the compensation actually ran
  assert.deepEqual(run.steps.map((step) => `${step.nodeId}:${step.status}`), [
    "input:succeeded",
    "charge:succeeded",
    "refund:succeeded",
    "final:succeeded"
  ]);
  const charge = run.steps.find((step) => step.nodeId === "charge") as unknown as {
    errorHandled?: { by: string; goto?: string[]; update?: unknown; error: { name: string; attempts: number } };
  };
  assert.equal(charge.errorHandled?.by, "onError");
  assert.deepEqual(charge.errorHandled?.goto, ["refund"]);
  assert.deepEqual(charge.errorHandled?.update, { reason: "Error" });
  assert.equal(charge.errorHandled?.error.attempts, 2);
});

test("a successful charge leaves the error edge idle, so the refund does not run", async (t) => {
  t.mock.method(console, "log", () => {});
  const { run, calls } = await main("B-7", false);

  assert.equal(run.status, "succeeded");
  assert.equal(calls.charge, 1);
  assert.equal(calls.handler, 0);
  assert.deepEqual(calls.refund, []);
  assert.deepEqual(run.steps.map((step) => `${step.nodeId}:${step.status}`), [
    "input:succeeded",
    "charge:succeeded",
    "final:succeeded"
  ]);
});
