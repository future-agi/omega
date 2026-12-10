// Each client is called once with its request or goal, the sample's own fields win over the probe's,
// and an emergency stop with no id gets the default id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { standInRobot } from "../../stand-in-robot.ts";
import { main } from "./clients.ts";
import { main as output } from "./clients-output.ts";

test("the kit calls each client once, with the declared request and goal", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const robot = standInRobot();
  const kit = await main(robot);
  // The clients back the five flags they exercise; the provider's other declared flags and its protocols
  // have no probe here, so the kit is unverified, not passed.
  assert.equal(kit.status, "unverified");
  assert.equal(kit.report.gates.some((gate) => gate.status === "failed"), false);
  assert.deepEqual(robot.log, [
    'call /battery_state {"detail":"full"}',
    'goal /dock {"station":1}',
    'call /stop_motion {"reason":"omega-robotics-conformance"}'
  ]);
  const stop = kit.report.smokeResults.find((result) => result.kind === "emergency_stop");
  assert.equal(stop?.probeId, "ros2-emergency-stop");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    'sensor scan: {"topicId":"/tb4/scan","modality":"event","payload":{"beams":360},"binaryBytes":2880,"metadata":{"frame":"base_scan"}}',
    'service battery: {"percent":87,"charging":false}',
    'action dock: {"accepted":true}',
    'emergency_stop ros2-emergency-stop: {"stopped":true}'
  ]);
});

test("the output script runs the example", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.ok(log.mock.calls.length > 0);
});
