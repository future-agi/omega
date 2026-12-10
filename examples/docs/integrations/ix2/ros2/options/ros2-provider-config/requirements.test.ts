// The requirement and evidence fields are recorded, not checked; through the kit, metadata is the
// kit's own and lands on the report.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./requirements.ts";

test("the descriptor records the requirements, and the kit passes whatever the environment holds", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  delete process.env.RMW_IMPLEMENTATION;
  delete process.env.ROS_DOMAIN_ID;
  const { descriptor, kit } = await main();
  assert.deepEqual(descriptor.requiredEnv, ["ROS_DOMAIN_ID", "RMW_IMPLEMENTATION"]);
  assert.ok(kit.report.transportBinding.capabilities.includes("auth_binding"), "requirements imply auth_binding");
  assert.equal(kit.report.gates.filter((gate) => gate.status === "failed").length, 0, "unset variables fail nothing");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "requiredEnv: ROS_DOMAIN_ID, RMW_IMPLEMENTATION",
    "credential refs: credential:fleet-api",
    "secret refs: secret:fleet-token",
    "evidence refs: doc:tb4-wiring-review, robotics-ros2-provider:turtlebot4, robotics-adapter:turtlebot4",
    "descriptor metadata.site: warehouse-3",
    "through the kit: report warehouse-3, descriptor not set"
  ]);
});
