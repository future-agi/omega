// The output script prints each step, the status and the output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./team-output.ts";

test("the team output lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "input (superstep 0): succeeded",
    "agent_1_planner (superstep 1): succeeded",
    "agent_2_writer (superstep 2): succeeded",
    "final (superstep 3): succeeded",
    "status: succeeded",
    'output: "2.4.0: fixed the retry loop in upload()."'
  ]);
});
