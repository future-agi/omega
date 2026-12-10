// The git branch-store example, keyless and model-free: a real git repository in a temp directory,
// real worktrees, and the verify commands really run in each child's worktree.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./git-branches.ts";

export const EXPECTED = [
  "desk-g1-0  committed [retry]  dropped [cache]",
  "desk-g2-1  committed []  dropped [note]",
  "desk-g2-2  committed [retry]  dropped [note]",
  "survivors: desk-g1-0 [retry, cache]; desk-g2-2 [retry, cache, note]",
  "branches: desk-g1-0, desk-g2-1, desk-g2-2, main"
];

test("a trait reaches a branch only when its verify command passes there", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, store } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual([...store.dropped.keys()], ["desk-g1-0", "desk-g2-1", "desk-g2-2"]);
  assert.deepEqual(result.culledByGeneration, [[], [], ["desk", "desk-g2-1"]]);
  assert.deepEqual(result.offspringByGeneration, [["desk-g1-0"], ["desk-g2-1", "desk-g2-2"]]);
});
