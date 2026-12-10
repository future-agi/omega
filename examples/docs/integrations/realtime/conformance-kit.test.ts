import assert from "node:assert/strict";
import { test } from "node:test";
import { createStaticOmegaSecretProvider } from "@omega/core";
import { runOmegaRealtimeProviderConformanceKit } from "@omega/realtime-adapter";
import { roomProvider } from "./room-provider.ts";
import { main as output } from "./conformance-kit-output.ts";
import { certify } from "./conformance-kit.ts";
import { FakeRoom } from "./fake-room.ts";

const PROBE_GATES = [
  "capability_probe:audio", "capability_probe:video", "capability_probe:text", "capability_probe:data", "capability_probe:duplex",
  "capability_probe:browserClient", "capability_probe:serverWorkers", "capability_probe:telephony", "capability_probe:recording",
  "capability_probe:ingress", "capability_probe:egress", "capability_probe:handoff", "capability_probe:interruptionSignals",
  "protocol_probe:webrtc", "protocol_probe:sip", "protocol_probe:data-channel"
];

test("with both credentials every check passes, and each declared capability with no probe is unverified, so the result is not ready", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const [withSecret, blocked] = await output();
  assert.deepEqual(withSecret!.report.gates.map((g) => g.id), [
    "descriptor_shape", "protocol_coverage", "runtime_coverage", "capability_coverage", "credential_readiness",
    "binding_present", "media_sources", "stats_pollers", "interrupt_sinks", "transport_stats", "interrupt_propagation",
    ...PROBE_GATES, "no_secret_values"
  ]);
  const verified = withSecret!.report.gates.filter((g) => g.id.includes("_probe:") && g.status === "passed").map((g) => g.id);
  assert.deepEqual(verified, ["capability_probe:data", "capability_probe:interruptionSignals", "protocol_probe:data-channel"]);
  assert.equal(withSecret!.report.gates.filter((g) => g.status === "unverified").length, 13);
  assert.equal(withSecret!.report.gates.some((g) => g.status === "failed"), false);
  assert.deepEqual([withSecret!.status, withSecret!.ready], ["unverified", false]);
  assert.equal(blocked!.ready, false);
  assert.equal(blocked!.credentialStatus, "blocked");
  assert.equal(JSON.stringify(withSecret).includes("room-secret"), false, "no secret value in the result");
  assert.equal(withSecret!.releaseEvidence.kind, "realtime_provider_conformance");
  assert.equal(withSecret!.releaseEvidence.passed, false);
  assert.match(withSecret!.releaseEvidence.fingerprint ?? "", /^[0-9a-f]{64}$/, "a sha256 of the report");
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]).slice(-2), [
    "without ROOM_API_SECRET: failed, ready false",
    "  credential_readiness                 failed"
  ]);
});

test("certify() is the example itself", async (t) => {
  t.after(() => { delete process.env.ROOM_API_KEY; delete process.env.ROOM_API_SECRET; });
  process.env.ROOM_API_KEY = "a-realistic-room-key";
  process.env.ROOM_API_SECRET = "a-realistic-room-secret";
  const result = await certify(new FakeRoom());
  assert.equal(result.summary.gates, 28);
});

for (const value of ["s", "1", "Zq7k"]) {
  test(`a short credential value ${JSON.stringify(value)} leaves kit words and gate statuses alone`, async (t) => {
    t.after(() => { delete process.env.ROOM_API_KEY; delete process.env.ROOM_API_SECRET; });
    process.env.ROOM_API_KEY = "a-realistic-room-key";
    process.env.ROOM_API_SECRET = value;
    const result = await certify(new FakeRoom());
    assert.equal(result.summary.gates, 28);
    const statuses = new Set(["passed", "failed", "warning", "skipped", "unverified"]);
    assert.ok(result.report.gates.every((g) => statuses.has(g.status)), "every gate status is intact");
    assert.ok(result.report.gates.every((g) => !g.summary.includes("[redacted]")), "no kit gate summary is rewritten");
    assert.equal(result.report.summary.includes("[redacted]"), false, "the report summary is the kit's own wording");
    const gate = result.report.gates.find((g) => g.id === "no_secret_values");
    if (value.length < 3) {
      assert.equal(gate?.status, "warning", "a value under 3 characters warns");
      assert.ok(gate?.summary.includes(`${value.length} character`), "the reason names the value's length");
      assert.equal(gate?.summary.includes(`"${value}"`), false, "and not the value");
    } else {
      assert.equal(gate?.status, "passed", "a 3 to 7 character value found nowhere is a clean pass");
    }
    assert.equal(gate?.metadata?.shortValueCount, 1);
    assert.equal(result.report.gates.some((g) => g.status === "failed"), false);
  });
}

test("a provider string holding a one-letter value as a whole token is still redacted", async () => {
  const result = await runOmegaRealtimeProviderConformanceKit({
    provider: roomProvider.adapter,
    secretProvider: createStaticOmegaSecretProvider({ values: { ROOM_API_KEY: "a-realistic-room-key", ROOM_API_SECRET: "s" } }),
    stats: false,
    interrupt: false,
    metadata: { note: "dialed as s today", count: "1 caller" }
  });
  assert.deepEqual((result.report.metadata as Record<string, unknown>)["note"], "dialed as [redacted] today");
  assert.equal(result.report.gates.find((g) => g.id === "no_secret_values")?.status, "warning");
  assert.equal(result.report.gates.some((g) => g.status === "failed"), false);
  assert.ok(result.report.gates.every((g) => !g.summary.includes("[redacted]")), "no kit gate summary is rewritten");
});
