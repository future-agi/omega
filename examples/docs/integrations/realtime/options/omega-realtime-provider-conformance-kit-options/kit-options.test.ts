import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeRoom } from "../../fake-room.ts";
import { main } from "./kit-options.ts";

test("each requirement shows up as its own failed gate, and the labels reach the evidence", async () => {
  const result = await main(new FakeRoom());
  const failed = result.report.gates.filter((g) => g.status === "failed").map((g) => g.id);
  // The interrupt that missed "recorder" is also the failed evidence for the declared interruptionSignals.
  assert.deepEqual(failed, ["capability_coverage", "transport_stats", "interrupt_propagation", "capability_probe:interruptionSignals"]);
  assert.equal(result.ready, false);
  assert.equal(result.checkedAt, "2026-09-25T09:00:00.000Z");
  assert.deepEqual([result.releaseEvidence.id, result.releaseEvidence.uri], ["browser-desk-kit", "s3://evidence/browser-desk.json"]);
  assert.equal(result.proofReceipt.surface, "web-realtime");
  assert.deepEqual([result.summary.package, result.summary.adapterFamily], ["@acme/omega-web-room", "web-provider"]);
  assert.equal(result.report.gates.find((g) => g.id === "credential_readiness")?.status, "passed", "no credentials declared, none needed");
  assert.equal(result.report.metadata?.ci, "nightly");
});

test("without requiredProtocols and requiredRuntimes, the kit holds a web provider to the transports its capabilities imply", async () => {
  const { runOmegaRealtimeProviderConformanceKit } = await import("@omega/realtime-adapter");
  const { createOmegaWebRealtimeProvider } = await import("@omega/realtime-web-provider");
  const result = await runOmegaRealtimeProviderConformanceKit({ provider: createOmegaWebRealtimeProvider().roomProvider.adapter, stats: false, interrupt: false });
  const failed = result.report.gates.filter((g) => g.status === "failed").map((g) => g.id);
  assert.deepEqual(failed, []);
  const coverage = result.report.gates.filter((g) => g.id === "protocol_coverage" || g.id === "runtime_coverage");
  assert.deepEqual(coverage.map((g) => [g.id, g.status, g.metadata?.requirementSource]), [
    ["protocol_coverage", "passed", "capabilities"],
    ["runtime_coverage", "passed", "capabilities"]
  ]);
  assert.equal(result.ready, false);
});

test("a provider that declares credentials, given neither secretProvider nor credentialResolution, fails credential_readiness", async () => {
  const { runOmegaRealtimeProviderConformanceKit } = await import("@omega/realtime-adapter");
  const { createOmegaRoomRealtimeProvider } = await import("@omega/realtime-room-provider");
  const provider = createOmegaRoomRealtimeProvider({
    credentials: [{ id: "apiKey", use: "api_key", reference: { name: "ROOM_API_KEY" } }]
  });
  const result = await runOmegaRealtimeProviderConformanceKit({ provider: provider.adapter, stats: false, interrupt: false });
  const gate = result.report.gates.find((g) => g.id === "credential_readiness");
  assert.equal(gate?.status, "failed");
  assert.equal(gate?.summary, "Realtime adapter conformance requires credential resolution evidence.");
  assert.equal(result.ready, false);
});
