// The read-only check touches only the sensor and the service, proves the wiring, and is never ready;
// a declared capability or protocol nothing exercised is unverified.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runOmegaRos2RoboticsProviderConformanceKit } from "@omega/robotics-ros2-provider";
import { standInRobot } from "./stand-in-robot.ts";
import { turtlebotClients } from "./wrap-clients.ts";
import { main } from "./check-a-robot.ts";
import { main as output } from "./check-a-robot-output.ts";

test("the read-only kit never moves the robot and reports unverified, not ready", async (t) => {
  t.mock.method(console, "log", () => {});
  const robot = standInRobot();
  const kit = await main(robot);
  assert.deepEqual(robot.log, ["read /odom", "call /battery_state"]);
  assert.equal(robot.moved(), false);
  assert.equal(kit.status, "unverified");
  assert.equal(kit.ready, false);
  assert.equal(kit.releaseEvidence.kind, "robotics_provider_conformance");
  assert.equal(kit.releaseEvidence.passed, false);
  assert.equal(kit.report.descriptor.robotId, "tb4-01");
});

test("the kit's defaults are read-only too; motion: true sends the goal and triggers the stop, which verifies no flag without a probe", async () => {
  const quiet = standInRobot();
  const byDefault = await runOmegaRos2RoboticsProviderConformanceKit({ id: "turtlebot4", bindingOptions: turtlebotClients(quiet) });
  assert.deepEqual(quiet.log, ["read /odom", "call /battery_state"]);
  assert.equal(byDefault.status, "unverified");
  const robot = standInRobot();
  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    id: "turtlebot4",
    bindingOptions: turtlebotClients(robot),
    smoke: { motion: true }
  });
  assert.deepEqual(robot.log, [
    "read /odom",
    "call /battery_state",
    'goal /navigate_to_pose {"x":2,"y":3}',
    'call /emergency_stop {"reason":"omega-robotics-conformance"}'
  ]);
  // Every smoke gate passed, but the smoke step is evidence for no flag: only proofReceipt, which the kit
  // checks itself, is verified without a probe.
  assert.deepEqual(kit.report.gates.filter((gate) => gate.id.endsWith("_smoke")).map((gate) => gate.status), ["passed", "passed", "passed", "passed"]);
  const verified = kit.report.gates.filter((gate) => gate.id.includes("_probe:") && gate.status === "passed").map((gate) => gate.id);
  assert.deepEqual(verified, ["capability_probe:proofReceipt"]);
  assert.equal(kit.report.gates.some((gate) => gate.status === "failed"), false);
  // The provider declares ros2, dds and sixteen more flags that no probe exercised.
  assert.deepEqual([kit.status, kit.ready], ["unverified", false]);
});

test("the output script prints the gates and the robot's command log", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines[0], "kit: unverified, ready: false");
  assert.equal(lines.length, 19);
  assert.equal(lines.at(-3), "  verified: proofReceipt");
  assert.equal(lines.at(-1), "robot received: read /odom, call /battery_state");
  assert.ok(lines.includes("  action_smoke                 skipped"));
  assert.ok(lines.includes("  emergency_stop_smoke         skipped"));
});
