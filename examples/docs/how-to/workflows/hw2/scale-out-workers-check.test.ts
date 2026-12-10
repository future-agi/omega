// Pins the lines the "Check that it works" output block of "Scale out workers" shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./scale-out-workers-check.ts";

test("the check prints the pool's runs, then the fenced and the recovered drill run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "3 workers ran 6 runs, 6 distinct",
    "worker-b on host-b claimed ticket 7 and stopped answering",
    "0.4 s later: worker-3 ran 0; ticket 7 is running, leased to host-b",
    "1.8 s later: worker-3 ran 1; ticket 7 is succeeded, recovered by worker-3"
  ]);
});
