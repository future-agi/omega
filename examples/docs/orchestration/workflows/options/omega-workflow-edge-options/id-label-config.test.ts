// The derived id, an explicit id and label, and a condition kept in config.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./id-label-config.ts";

test("edge id, label and config", async () => {
  const [derived, named, fallback] = await main();
  assert.deepEqual(derived, { id: "check-stock-ship-order", source: "check_stock", target: "Ship Order" });
  assert.deepEqual(named, { id: "approved", source: "review", target: "publish", label: "Approved" });
  assert.equal(fallback!.kind, "fallback");
  assert.equal(fallback!.condition, undefined);
  assert.deepEqual(fallback!.config, { condition: { path: "output.reason", exists: true }, owner: "ops" });
});
