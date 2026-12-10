// R1-realtime-kits-b (b) and (c): the five robotics flags the smoke step calls (sensorStream, serviceCall,
// actionGoal, actuatorCommand, emergencyStop) need an explicit probe, as every realtime capability does;
// a passed smoke gate is no longer their evidence. An unverified run scores 0 in its release evidence,
// like a failed one, and keeps the label `unverified`. proofReceipt keeps its documented fallback, the
// kit's own receipt conversion. One case per property.
import { describe, expect, it } from "vitest";
import * as robotics from "./index.js";

type Flag = keyof robotics.OmegaRoboticsAdapterCapabilityFlags;

const FLAGS: readonly Flag[] = [
  "sensorStream", "actuatorCommand", "serviceCall", "actionGoal", "telemetry", "binaryFrames", "multimodalInput",
  "multimodalOutput", "duplex", "interrupt", "emergencyStop", "orderedDelivery", "auth", "sandbox", "safetyEnvelope",
  "proofReceipt", "traceExport"
];
const SMOKE_KIND: Readonly<Partial<Record<Flag, string>>> = {
  sensorStream: "sensor_smoke", serviceCall: "service_smoke", actionGoal: "action_smoke", actuatorCommand: "action_smoke", emergencyStop: "emergency_stop_smoke"
};

function only(flag?: Flag): robotics.OmegaRoboticsAdapterCapabilityFlags {
  return Object.fromEntries(FLAGS.map((item) => [item, item === flag])) as robotics.OmegaRoboticsAdapterCapabilityFlags;
}

/** A robot with one probe of each kind; every one of them works, so every smoke gate passes. */
function binding(config: robotics.OmegaRoboticsAdapterConfig, calls: string[] = []) {
  return robotics.createOmegaRoboticsAdapterBinding(config, {
    sensorProbes: [{ id: "odom", topic: "/odom", read: () => { calls.push("smoke read"); return { payload: { x: 1 } }; } }],
    serviceProbes: [{ id: "status", service: "/status", call: () => { calls.push("smoke call"); return { ok: true }; } }],
    actionProbes: [{ id: "move", action: "/move", sendGoal: () => { calls.push("smoke goal"); return { accepted: true }; } }],
    emergencyStopProbes: [{ id: "estop", stop: () => { calls.push("smoke stop"); return { stopped: true }; } }]
  });
}

function kit(config: robotics.OmegaRoboticsAdapterConfig, extra: Partial<robotics.OmegaRoboticsProviderConformanceKitOptions> = {}, calls: string[] = []) {
  return robotics.runOmegaRoboticsProviderConformanceKit({
    provider: robotics.createOmegaRoboticsProviderAdapter(config),
    binding: binding(config, calls),
    requireBinding: true,
    smoke: { motion: true },
    // The adapter's default descriptor lists the `custom` protocol; a working transport probe answers for it.
    protocolProbes: { custom: () => ({ ok: true }) },
    ...extra
  });
}

const gate = (result: { report: robotics.OmegaRoboticsAdapterConformanceReport }, id: string) => result.report.gates.find((item) => item.id === id);

describe("the smoke step is not evidence for a declared flag", () => {
  for (const [flag, smokeGate] of Object.entries(SMOKE_KIND) as [Flag, string][]) {
    it(`${flag}: ${smokeGate} passed, but with no probe the flag is unverified and the run is not ready`, async () => {
      const config = { id: `robot-${flag}`, capabilities: only(flag) };
      const result = await kit(config);
      expect(gate(result, smokeGate)?.status).toBe("passed");
      expect(gate(result, `capability_probe:${flag}`)).toMatchObject({
        status: "unverified",
        summary: `Declared capability ${flag} has no probe, so it is not verified (${smokeGate} is not evidence for it). Pass capabilityProbes.${flag}, or declare ${flag}: false.`,
        metadata: { source: "none" }
      });
      expect([result.status, result.ready]).toEqual(["unverified", false]);
      expect(result.releaseEvidence.metadata).toMatchObject({ unverifiedCapabilities: [flag] });
    });

    it(`${flag}: an explicit probe is its evidence: it passes while the piece works and fails once it is gone`, async () => {
      const config = { id: `robot-${flag}-probed`, capabilities: only(flag) };
      const calls: string[] = [];
      let works = true;
      const probe = () => { calls.push(`probe ${flag}`); return works ? { ok: true, summary: `${flag} answered` } : { ok: false, summary: `${flag} is gone` }; };
      const working = await kit(config, { capabilityProbes: { [flag]: probe } }, calls);
      expect(gate(working, `capability_probe:${flag}`)).toMatchObject({ status: "passed", metadata: { source: "probe" } });
      expect([working.status, working.ready]).toEqual(["passed", true]);
      expect(calls).toContain(`probe ${flag}`);
      works = false;
      const broken = await kit(config, { capabilityProbes: { [flag]: probe } });
      expect(gate(broken, `capability_probe:${flag}`)?.status).toBe("failed");
      expect(broken.ready).toBe(false);
    });
  }

  it("OMEGA_ROBOTICS_SMOKE_EVIDENCE, the map that made the smoke gates evidence, is gone from the package", () => {
    expect("OMEGA_ROBOTICS_SMOKE_EVIDENCE" in robotics).toBe(false);
  });
});

describe("release evidence score: unverified scores 0 and keeps its label", () => {
  it("an unverified run's evidence has score 0, passed false and status unverified, never failed", async () => {
    const result = await kit({ id: "robot-claims", capabilities: only("telemetry") });
    expect(result.status).toBe("unverified");
    expect(result.releaseEvidence).toMatchObject({ status: "unverified", passed: false, score: 0 });
    expect(result.releaseEvidence.status).not.toBe("failed");
  });

  it("passed scores 1, warning 0.75 and failed 0 (control)", async () => {
    const config = { id: "robot-scores", capabilities: only() };
    expect((await kit(config)).releaseEvidence).toMatchObject({ status: "passed", score: 1 });
    expect((await kit(config, { smoke: {} })).releaseEvidence).toMatchObject({ status: "warning", score: 0.75 });
    expect((await kit(config, { requiredSensorProbes: 2 })).releaseEvidence).toMatchObject({ status: "failed", score: 0 });
  });
});

describe("proofReceipt keeps its documented fallback", () => {
  it("without a probe it is checked by converting the run's report to a receipt, which tests the kit, not the provider (control)", async () => {
    const result = await kit({ id: "robot-receipt", capabilities: only("proofReceipt") });
    expect(gate(result, "capability_probe:proofReceipt")).toMatchObject({ status: "passed", metadata: { source: "proof_receipt_conversion" } });
  });

  it("a probe for proofReceipt replaces the conversion (control)", async () => {
    const result = await kit({ id: "robot-receipt-probe", capabilities: only("proofReceipt") }, {
      capabilityProbes: { proofReceipt: () => ({ ok: false, summary: "the robot's own receipt signature did not verify" }) }
    });
    expect(gate(result, "capability_probe:proofReceipt")).toMatchObject({ status: "failed", metadata: { source: "probe" } });
  });
});
