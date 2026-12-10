// The real gate on a throwaway tree: a violation fails, a baseline entry that names it excuses it, a
// warning never fails, and --release ignores the baseline and fails on the warning too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./gate-modes.ts";

test("a baseline excuses only what it names, and --release fails on warnings", async (t) => {
  t.mock.method(console, "log", () => {});
  const steps = await main();
  assert.deepEqual(steps["no baseline"], { exit: 1, violations: 1, warnings: 1 });
  assert.deepEqual(steps["with baseline"], { exit: 0, violations: 0, warnings: 1 });
  assert.deepEqual(steps["--release"], { exit: 1, violations: 2, warnings: 0 });
});
