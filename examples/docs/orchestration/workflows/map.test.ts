// One child run per ticket, never more than two at once, and the results in ticket order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./map.ts";

test("a map step runs the workflow once per item, capped, and keeps item order", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { run, mostAtOnce } = await main();

  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output, ["billing", "general", "billing", "general"]);
  assert.equal(mostAtOnce, 2);
  const step = run.steps.find((item) => item.nodeId === "each")!;
  assert.equal(step.kind, "map");
  assert.deepEqual(step.childRuns!.map((child) => [child.index, child.status]), [
    [0, "succeeded"],
    [1, "succeeded"],
    [2, "succeeded"],
    [3, "succeeded"]
  ]);
  assert.equal(log.mock.calls[1]!.arguments[0], "4 child runs, at most 2 at once");
});
