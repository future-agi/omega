// The kit passes the built-in loopback transport on all ten scenarios, and fails a driver that
// hides one fault on exactly the scenario for that fault.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./transport-kit.ts";

test("the transport kit passes a correct driver and names what a broken one fails", async (t) => {
  t.mock.method(console, "log", () => {});
  const { good, broken } = await main();
  assert.equal(good.passed, true);
  assert.deepEqual(good.counts, { total: 10, passed: 10, failed: 0, skipped: 0 });
  assert.equal(good.transportKind, "loopback");

  assert.equal(broken.passed, false);
  const failed = broken.scenarios.filter((s) => s.outcome === "fail").map((s) => s.scenario);
  assert.deepEqual(failed, ["negotiate_before_send"]);
  assert.equal(broken.counts.passed, 9);
});
