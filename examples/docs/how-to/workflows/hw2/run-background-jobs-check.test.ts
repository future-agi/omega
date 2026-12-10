// Pins the lines the "Check that it works" output block of "Run background jobs" shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./run-background-jobs-check.ts";
import { JOB_ANSWERS } from "./replies.ts";

test("the check prints the queue, the drain and each recorded answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["queued 2 jobs"],
    ["jobs-1 ran 2, then stopped: idle"],
    [`succeeded: ${JOB_ANSWERS[0]}`],
    [`succeeded: ${JOB_ANSWERS[1]}`]
  ]);
});
