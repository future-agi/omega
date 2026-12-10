// The descriptor's fields and their projection: protocols[0] is the transport protocol, runtime (or
// runtimes[0]) the runtime, the capability flags decide the family and the portable capabilities,
// the three modality lists and the flags the modalities, required refs add auth_binding, evidence
// refs add proof_receipt, and the rest is recorded in the binding's metadata. The conformance gates
// read the descriptor's id, provider, protocols and the projection.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaTransportBindingFromRoboticsDescriptor as project } from "@omega/core";
import { runOmegaRoboticsAdapterConformance } from "@omega/robotics-adapter";
import { main } from "./descriptor.ts";

test("descriptor projection and the gates that read it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { binding } = await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "family continuous_duplex; protocol modbus; runtime plc",
    "capabilities agent_message, agent_task, tool_call, streaming, ordered_delivery, trace_export, " +
      "multimodal_input, multimodal_output, duplex, interrupt, proof_receipt, auth_binding",
    "modalities event, text",
    "descriptor_shape     passed",
    "protocol_coverage    passed",
    "capability_coverage  failed",
    "modality_coverage    passed",
    "bare descriptor: failed, Robotics adapter descriptor arm-02 is missing provider, protocols."
  ]);
  assert.equal(binding.endpoint, "tcp://10.0.4.21:502");
  assert.deepEqual(binding.evidenceRefs, ["fat:arm-01"]);
  assert.equal(binding.id, "arm-01.transport-binding");
  assert.deepEqual(
    [binding.metadata?.robotId, binding.metadata?.name, binding.metadata?.provider, binding.metadata?.requiredSecretRefs],
    ["cell-4/arm-01", "Packing arm", "acme-arm", ["secret:arm-gateway"]]);
  assert.deepEqual(binding.metadata?.descriptorMetadata, { cell: 4 });
  assert.deepEqual(binding.metadata?.runtimes, ["gateway", "plc"]);
});

test("each flag and list changes the projection", () => {
  const base = { id: "bot", capabilities: {} };
  const bare = project(base);
  assert.deepEqual([bare.family, bare.transportProtocol, bare.runtime, bare.capabilities, bare.modalities],
    ["custom", "custom", undefined, [], []]);
  assert.equal(project({ ...base, runtimes: ["gateway", "plc"] }).runtime, "gateway", "runtimes[0] without runtime");
  assert.equal(project({ ...base, capabilities: { telemetry: true } }).family, "continuous_duplex");
  assert.equal(project({ ...base, capabilities: { serviceCall: true } }).family, "discrete_invocation");
  assert.ok(project({ ...base, capabilities: { safetyEnvelope: true } }).capabilities.includes("sandbox"));
  assert.ok(project({ ...base, capabilities: { binaryFrames: true } }).capabilities.includes("binary_frame"));
  assert.deepEqual(project({ ...base, requiredEnv: ["ARM_TOKEN"] }).capabilities, ["auth_binding"]);
  assert.deepEqual(project({ ...base, requiredCredentialRefs: ["credential:arm"] }).capabilities, ["auth_binding"]);
  assert.deepEqual(project({ ...base, evidenceRefs: ["fat:bot"] }).capabilities, ["proof_receipt"]);
  assert.deepEqual(project({ ...base, sensorModalities: ["video"] }).modalities, ["video"]);
});

test("a transport binding from another descriptor fails the projection gate", async () => {
  const descriptor = { id: "arm-01", provider: "acme-arm", protocols: ["modbus"], capabilities: {} };
  const other = project({ ...descriptor, id: "arm-99" });
  const report = await runOmegaRoboticsAdapterConformance({ descriptor, transportBinding: other, smoke: false });
  assert.equal(report.gates.find((gate) => gate.id === "transport_binding_projection")?.status, "failed");
});
