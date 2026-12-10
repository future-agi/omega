// Declared protocols, capabilities and modalities are compared with the kit's requirements.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./coverage.ts";

test("each declaration fails its coverage gate until the requirement matches it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const results = await main();
  assert.equal(results["defaults"]!.protocol_coverage, "passed");
  assert.equal(results["ros2 only"]!.protocol_coverage, "failed");
  assert.equal(results["ros2 only, required"]!.protocol_coverage, "passed");
  assert.equal(results["no stop or interrupt"]!.capability_coverage, "failed");
  assert.equal(results["event sensors only"]!.modality_coverage, "failed");
  assert.equal(results["event sensors, required"]!.modality_coverage, "passed");
  assert.equal(results["event sensors, required"]!.capability_coverage, "passed");
  assert.equal(results["defaults"]!.binding_present, "skipped", "requireBinding: false and no binding");
  assert.equal(log.mock.calls.length, 6);
  assert.equal(String(log.mock.calls[3]!.arguments[0]), "no stop or interrupt     protocol passed, capability failed, modality passed");
});
