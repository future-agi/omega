// The kit's labels and ids reach its evidence, receipt and summary; a required binding that is
// missing fails the kit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { standInRobot } from "../../stand-in-robot.ts";
import { main } from "./evidence-and-labels.ts";
import { main as output } from "./evidence-and-labels-output.ts";

test("the evidence and receipt carry the given ids and labels", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { kit, unbound } = await main(standInRobot());
  assert.equal(kit.checkedAt, "2026-09-25T09:00:00.000Z");
  assert.equal(kit.proofReceipt.subject.kind, "robotics_provider_conformance");
  assert.deepEqual(kit.proofReceipt.evidenceRefs?.ci, ["run:8812"]);
  assert.equal(kit.report.metadata?.site, "warehouse-3");
  assert.equal(unbound.status, "failed");
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "evidence tb4-01-conformance: unverified, uri s3://evidence/tb4-01/robotics.report.json",
    "  fingerprint a sha256 of the report",
    "  metadata ciRun 8812, package @acme/tb4-ros2",
    "receipt surface warehouse-robots, generated 2026-09-25T09:00:00.000Z",
    "summary package @acme/tb4-ros2, family turtlebot",
    "no binding: failed, binding_present failed"
  ]);
});

test("the output script runs the example against the stand-in robot", async (t) => {
  t.mock.method(console, "log", () => {});
  const { kit } = await output();
  assert.equal(kit.releaseEvidence.id, "tb4-01-conformance");
});
