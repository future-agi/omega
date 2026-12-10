// toolConcurrency applies only when the agent spec sets no toolConcurrency of its own, which the
// default buildAgentSpec does (4); maxConcurrentNestedRuns caps member runs of one drive.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./concurrency-no-key.ts";
import "./concurrency.ts";

test("each setting changes how many calls run at once", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await main();
  assert.deepEqual(result, [
    "defaults                           lookups at once: 3, members at once: 3",
    "toolConcurrency 1                  lookups at once: 3, members at once: 3",
    "toolConcurrency 1, own agent spec  lookups at once: 1, members at once: 3",
    "maxConcurrentNestedRuns 1          lookups at once: 3, members at once: 1"
  ]);
});
