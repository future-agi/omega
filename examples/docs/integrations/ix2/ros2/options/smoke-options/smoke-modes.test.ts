// Each smoke setting decides what reaches the robot, and the minimums decide whether a kind left out
// fails or is only skipped. The default is read-only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smoke-modes.ts";
import { main as output } from "./smoke-modes-output.ts";

test("what each mode sends to the robot, and the status it earns", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const robots = await output();
  assert.equal(robots["default"]!.moved(), false);
  assert.equal(robots["full check"]!.moved(), true);
  assert.equal(robots["no motion, minimums kept"]!.moved(), false);
  assert.deepEqual(robots["sensor only"]!.log, ["read /odom"]);
  assert.deepEqual(robots["no smoke"]!.log, []);
  assert.ok(robots["drill reason"]!.log.at(-1)!.includes("weekly safety drill"));
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "default                   unverified ready false",
    "  robot received: read /odom, call /battery_state",
    "full check                unverified ready false",
    '  robot received: read /odom, call /battery_state, goal /navigate_to_pose {"x":2,"y":3}, call /emergency_stop {"reason":"omega-robotics-conformance"}',
    "no motion, minimums kept  failed     ready false",
    "  robot received: read /odom, call /battery_state",
    "sensor only               unverified ready false",
    "  robot received: read /odom",
    "no smoke                  unverified ready false",
    "  robot received: nothing",
    "drill reason              unverified ready false",
    '  robot received: read /odom, call /battery_state, goal /navigate_to_pose {"x":2,"y":3}, call /emergency_stop {"reason":"weekly safety drill"}'
  ]);
});

test("a probe that throws fails its smoke gate and the kit, without stopping the other probes", async (t) => {
  t.mock.method(console, "log", () => {});
  const { standInRobot } = await import("../../stand-in-robot.ts");
  const kits = await main(() => standInRobot({ failing: ["/battery_state"] }));
  const kit = kits["full check"]!;
  const gates = Object.fromEntries(kit.report.gates.map((gate) => [gate.id, gate.status]));
  assert.equal(kit.status, "failed");
  assert.equal(gates.service_smoke, "failed");
  assert.equal(gates.sensor_smoke, "passed");
  assert.equal(gates.action_smoke, "passed", "the probes after the failed one still ran");
  const failed = kit.report.smokeResults.find((result) => result.status === "failed");
  assert.equal(failed?.summary, "service probe battery failed: /battery_state did not answer.");
});
