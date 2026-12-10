// The binding's probes, id, encodings, evidence and metadata come from the binding options.
import assert from "node:assert/strict";
import { test } from "node:test";
import { standInRobot } from "../../stand-in-robot.ts";
import { main } from "./binding.ts";
import { main as output } from "./binding-output.ts";

test("both stop lists become probes, and the labels reach the binding and its transport", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const robot = standInRobot();
  const { plain, labelled } = await main(robot);
  assert.equal(plain.id, "turtlebot4.binding", "the default id is <provider id>.binding");
  assert.equal(labelled.sensorProbes.length, 1);
  assert.equal(labelled.serviceProbes.length, 1);
  assert.equal(labelled.actionProbes.length, 1);
  assert.deepEqual(labelled.emergencyStopProbes.map((probe) => probe.id), ["bumper-stop", "estop"]);
  assert.ok(labelled.transportBinding.evidenceRefs.includes("doc:tb4-wiring-review"));
  assert.equal(labelled.emergencyStopProbes[0]!.metadata?.rosEmergencyStopKind, "topic");
  assert.equal(labelled.emergencyStopProbes[1]!.metadata?.rosEmergencyStopKind, "service");
  assert.deepEqual(robot.log, [], "building a binding calls no client");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "turtlebot4.binding: stops estop; encodings cdr, cbor",
    "tb4-01.binding: stops bumper-stop + estop; encodings cdr",
    'labelled metadata: {"providerKit":"robotics-ros2-provider","rosNamespace":"/","rosDomainIdEnv":"ROS_DOMAIN_ID","sensorSubscriptions":1,"serviceClients":1,"actionClients":1,"emergencyStopClients":2,"cabinet":"B"}'
  ]);
});

test("the output script runs the example", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.ok(log.mock.calls.length > 0);
});
