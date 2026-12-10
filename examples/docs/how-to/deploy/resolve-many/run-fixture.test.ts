// The page's runner command: serves the refund-review fixture and runs main() plus both background forms against it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runFixture } from "./run-fixture.ts";

test("run-fixture resolves an approve/reject batch, then answers 202 for the background form (SDK and wire)", { timeout: 90_000 }, async (t) => {
  t.mock.method(console, "log", () => {});
  const { summary } = await runFixture();
  assert.deepEqual(summary.receipts, ["approve", "reject"]);
  assert.equal(summary.pendingAfter, 0);
  assert.deepEqual(summary.sdkBackgroundStatuses, [202]);
  assert.deepEqual(summary.wireBackground, { status: 202, receipts: 2 });
});
