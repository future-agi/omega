// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./stale-recovery-output.ts";

test("the output script prints the idle worker, the rescue and the recovered run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "worker-b without recovery: dispatched 0",
    "worker-b with recoverStaleAfterMs: 0: dispatched 1",
    "  checkpoint: queued, \"Recovered stale running job for redispatch.\" by worker-b",
    "run: succeeded, assigned to worker-b",
    "output: Echo: Summarize last night's alerts."
  ]);
});
