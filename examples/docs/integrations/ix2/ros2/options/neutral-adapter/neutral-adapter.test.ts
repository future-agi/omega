// The vendor-neutral adapter: a descriptor with its own protocols, a binding built by the factory,
// the same kit, and the report-only function.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./neutral-adapter.ts";
import { main as output } from "./neutral-adapter-output.ts";

test("the kit reads the sensor, skips the stop, and the report-only call touches nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const calls: string[] = [];
  const { kit, report } = await main(
    () => {
      calls.push("read joints");
      return { angles: [0, 90, 45] };
    },
    () => {
      calls.push("halt");
    }
  );
  assert.deepEqual(calls, ["read joints"], "the stop is excluded, and smoke: false reads nothing more");
  const skipped = (gates: readonly { id: string; status: string }[]) =>
    gates.filter((gate) => gate.status === "skipped").map((gate) => gate.id);
  assert.deepEqual(skipped(kit.report.gates), ["service_smoke", "action_smoke", "emergency_stop_smoke"]);
  assert.equal(skipped(report.gates).length, 4, "smoke: false skips every smoke gate");
  assert.equal(kit.report.gates.some((gate) => gate.status === "failed"), false);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "kit: unverified; provider acme-arm; runtimes plc, gateway",
    "report only: unverified, 21 gates, family continuous_duplex"
  ]);
});

test("the output script runs the example", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.ok(log.mock.calls.length > 0);
});
