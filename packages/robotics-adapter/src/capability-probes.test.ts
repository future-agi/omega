// F-L12-01, robotics half: protocol and capability coverage compared the descriptor's own declaration
// with a required list. Each declared capability flag and protocol now needs a probe (the smoke step is
// not evidence, R1-realtime-kits-b; only proofReceipt falls back to the kit's receipt conversion);
// without one the gate is `unverified` and the kit is not ready. The per-flag and per-protocol cases are
// the mutation test.
import { describe, expect, it } from "vitest";
import * as robotics from "./index.js";

type Flag = keyof robotics.OmegaRoboticsAdapterCapabilityFlags;

const FLAGS: readonly Flag[] = [
  "sensorStream", "actuatorCommand", "serviceCall", "actionGoal", "telemetry", "binaryFrames", "multimodalInput",
  "multimodalOutput", "duplex", "interrupt", "emergencyStop", "orderedDelivery", "auth", "sandbox", "safetyEnvelope",
  "proofReceipt", "traceExport"
];
const SMOKE_BACKED: Readonly<Partial<Record<Flag, "sensor" | "service" | "action" | "emergency_stop">>> = {
  sensorStream: "sensor", serviceCall: "service", actionGoal: "action", actuatorCommand: "action", emergencyStop: "emergency_stop"
};
const PROBE_ONLY = FLAGS.filter((flag) => SMOKE_BACKED[flag] === undefined && flag !== "proofReceipt");

function only(flag?: Flag): robotics.OmegaRoboticsAdapterCapabilityFlags {
  return Object.fromEntries(FLAGS.map((item) => [item, item === flag])) as robotics.OmegaRoboticsAdapterCapabilityFlags;
}

/** A robot whose pieces a probe exercises; removing one is the mutant. */
class FakeRobot {
  private readonly removed = new Set<string>();
  remove(name: string): this { this.removed.add(name); return this; }
  has(name: string): boolean { return !this.removed.has(name); }
  exercise(name: string): robotics.OmegaRoboticsConformanceProbeResult {
    return this.has(name) ? { ok: true, summary: `${name} answered`, evidence: { piece: name } } : { ok: false, summary: `${name} is gone` };
  }
  binding(config: robotics.OmegaRoboticsAdapterConfig, kinds: readonly string[] = ["sensor", "service", "action", "emergency_stop"]) {
    const fail = (kind: string) => { if (!this.has(kind)) throw new Error(`${kind} is gone`); };
    return robotics.createOmegaRoboticsAdapterBinding(config, {
      sensorProbes: kinds.includes("sensor") ? [{ id: "odom", topic: "/odom", read: () => { fail("sensor"); return { payload: { x: 1 } }; } }] : [],
      serviceProbes: kinds.includes("service") ? [{ id: "status", service: "/status", call: () => { fail("service"); return { ok: true }; } }] : [],
      actionProbes: kinds.includes("action") ? [{ id: "move", action: "/move", sendGoal: () => { fail("action"); return { accepted: true }; } }] : [],
      emergencyStopProbes: kinds.includes("emergency_stop") ? [{ id: "estop", stop: () => { fail("emergency_stop"); return { stopped: true }; } }] : []
    });
  }
}

async function kit(
  config: robotics.OmegaRoboticsAdapterConfig,
  binding: robotics.OmegaRoboticsAdapterBinding,
  extra: Partial<robotics.OmegaRoboticsProviderConformanceKitOptions> = {}
) {
  return robotics.runOmegaRoboticsProviderConformanceKit({
    provider: robotics.createOmegaRoboticsProviderAdapter(config),
    binding,
    requireBinding: true,
    smoke: { motion: true },
    requiredProtocols: config.protocols ?? [],
    ...extra
  });
}

const gate = (result: { report: robotics.OmegaRoboticsAdapterConformanceReport }, id: string) => result.report.gates.find((item) => item.id === id);
const customProbe = { custom: () => ({ ok: true }) };

describe("F-L12-01 robotics: a declared capability flag needs evidence", () => {
  for (const flag of PROBE_ONLY) {
    it(`${flag}: passes with a working probe, fails when the piece is removed, and is unverified with no probe`, async () => {
      const config = { id: `robot-${flag}`, capabilities: only(flag) };
      const robot = new FakeRobot();
      const probes = { [flag]: () => robot.exercise(flag) };

      const working = await kit(config, robot.binding(config), { capabilityProbes: probes, protocolProbes: customProbe });
      expect(gate(working, `capability_probe:${flag}`)).toMatchObject({ status: "passed", metadata: { source: "probe", evidence: { piece: flag } } });
      expect([working.status, working.ready]).toEqual(["passed", true]);

      robot.remove(flag);
      const removed = await kit(config, robot.binding(config), { capabilityProbes: probes, protocolProbes: customProbe });
      expect(gate(removed, `capability_probe:${flag}`)?.status).toBe("failed");
      expect(removed.ready).toBe(false);

      const unprobed = await kit(config, robot.binding(config), { protocolProbes: customProbe });
      expect(gate(unprobed, `capability_probe:${flag}`)?.status).toBe("unverified");
      expect(gate(unprobed, `capability_probe:${flag}`)?.summary).toContain(`Pass capabilityProbes.${flag}, or declare ${flag}: false.`);
      expect([unprobed.status, unprobed.ready]).toEqual(["unverified", false]);
    });
  }

  for (const [flag, kind] of Object.entries(SMOKE_BACKED) as [Flag, string][]) {
    it(`${flag}: its ${kind} smoke passing is not evidence; it needs a probe, which passes while the piece works and fails once it is gone`, async () => {
      const config = { id: `robot-${flag}`, capabilities: only(flag) };
      const smokeOnly = await kit(config, new FakeRobot().binding(config), { protocolProbes: customProbe });
      expect(gate(smokeOnly, `${kind}_smoke`)?.status).toBe("passed");
      expect(gate(smokeOnly, `capability_probe:${flag}`)).toMatchObject({ status: "unverified", metadata: { source: "none" } });
      expect(smokeOnly.ready).toBe(false);

      const robot = new FakeRobot();
      const probes = { [flag]: () => robot.exercise(flag) };
      const working = await kit(config, robot.binding(config), { capabilityProbes: probes, protocolProbes: customProbe });
      expect(gate(working, `capability_probe:${flag}`)).toMatchObject({ status: "passed", metadata: { source: "probe" } });
      expect(working.ready).toBe(true);

      robot.remove(flag);
      const broken = await kit(config, robot.binding(config), { capabilityProbes: probes, protocolProbes: customProbe });
      expect(gate(broken, `capability_probe:${flag}`)?.status).toBe("failed");
      expect(broken.ready).toBe(false);
    });
  }

  it("actionGoal and emergencyStop probes are held back under the read-only default smoke, which sends no goal and no stop", async () => {
    const config = { id: "robot-readonly", capabilities: { ...only(), actionGoal: true, emergencyStop: true } };
    const probes = { actionGoal: () => ({ ok: true }), emergencyStop: () => ({ ok: true }) };
    const result = await kit(config, new FakeRobot().binding(config), { capabilityProbes: probes, protocolProbes: customProbe, smoke: {} });
    expect(gate(result, "capability_probe:actionGoal")?.status).toBe("unverified");
    expect(gate(result, "capability_probe:emergencyStop")?.summary).toContain("smoke: { motion: true }");
  });

  it("a probe passed for a smoke-backed flag is used instead of the smoke", async () => {
    const config = { id: "robot-override", capabilities: only("sensorStream") };
    const result = await kit(config, new FakeRobot().binding(config), {
      capabilityProbes: { sensorStream: () => ({ ok: false, summary: "the stream stalled after one sample" }) },
      protocolProbes: customProbe
    });
    expect(gate(result, "capability_probe:sensorStream")?.summary).toContain("the stream stalled after one sample");
    expect(result.ready).toBe(false);
  });

  it("proofReceipt: converting this run's report to a receipt is its evidence", async () => {
    const config = { id: "robot-receipt", capabilities: only("proofReceipt") };
    const result = await kit(config, new FakeRobot().binding(config), { protocolProbes: customProbe });
    expect(gate(result, "capability_probe:proofReceipt")).toMatchObject({ status: "passed", metadata: { source: "proof_receipt_conversion" } });
    expect(result.ready).toBe(true);
  });

  it("the adapter's default flags (proofReceipt, traceExport) are claims too: traceExport is unverified until probed", async () => {
    const config = { id: "robot-defaults" };
    const result = await kit(config, new FakeRobot().binding(config), { protocolProbes: customProbe });
    expect(gate(result, "capability_probe:proofReceipt")?.status).toBe("passed");
    expect(gate(result, "capability_probe:traceExport")?.status).toBe("unverified");
    expect(result.ready).toBe(false);
  });
});

describe("F-L12-01 robotics: a declared protocol needs a probe", () => {
  for (const protocol of ["ros2", "dds", "custom"]) {
    it(`${protocol}: passes with a working transport probe, fails when the transport is removed, and is unverified with no probe`, async () => {
      const config = { id: `robot-${protocol}`, protocols: [protocol], capabilities: only() };
      const robot = new FakeRobot();
      const probes = { [protocol]: () => robot.exercise(protocol) };
      const working = await kit(config, robot.binding(config), { protocolProbes: probes });
      expect(gate(working, `protocol_probe:${protocol}`)?.status).toBe("passed");
      expect(working.ready).toBe(true);

      robot.remove(protocol);
      const removed = await kit(config, robot.binding(config), { protocolProbes: probes });
      expect(gate(removed, `protocol_probe:${protocol}`)?.status).toBe("failed");
      expect(removed.ready).toBe(false);

      const unprobed = await kit(config, robot.binding(config));
      expect(gate(unprobed, `protocol_probe:${protocol}`)?.status).toBe("unverified");
      expect(unprobed.ready).toBe(false);
    });
  }

  it("protocol_coverage alone no longer makes a declared ros2 adapter ready", async () => {
    const config = { id: "robot-declared-ros2", protocols: ["ros2", "dds"], capabilities: only() };
    const result = await kit(config, new FakeRobot().binding(config));
    expect(gate(result, "protocol_coverage")?.status).toBe("passed");
    expect([result.status, result.ready]).toEqual(["unverified", false]);
  });
});

describe("F-L12-01 robotics: unverified evidence never reads as ready downstream", () => {
  it("release evidence is not passed and names what is unverified; the receipt is failed", async () => {
    const config = { id: "robot-claims", protocols: ["ros2"], capabilities: only("telemetry") };
    const result = await kit(config, new FakeRobot().binding(config));
    expect(result.releaseEvidence).toMatchObject({
      status: "unverified",
      passed: false,
      score: 0,
      metadata: {
        unverifiedGateIds: ["capability_probe:telemetry", "protocol_probe:ros2"],
        unverifiedCapabilities: ["telemetry"],
        unverifiedProtocols: ["ros2"]
      }
    });
    expect(result.proofReceipt.status).toBe("failed");
    expect(result.proofReceipt.checks.find((item) => item.id === "protocol_probe:ros2")).toMatchObject({ status: "failed", metadata: { verification: "unverified" } });
    expect(result.summary).toMatchObject({ ready: false, unverifiedGates: 2 });
  });

  it("a probe that runs past probeTimeoutMs fails its gate", async () => {
    const config = { id: "robot-slow", protocols: ["ros2"], capabilities: only() };
    const result = await kit(config, new FakeRobot().binding(config), { probeTimeoutMs: 30, protocolProbes: { ros2: () => new Promise(() => {}) } });
    expect(gate(result, "protocol_probe:ros2")?.summary).toContain("did not finish within 30 ms");
  });
});

describe("F-L12-01 robotics: probes follow the smoke step's safety rules", () => {
  it("smoke: false runs no probe, so every probed gate is unverified", async () => {
    let calls = 0;
    const config = { id: "robot-still", protocols: ["ros2"], capabilities: only("telemetry") };
    const probe = () => { calls += 1; return { ok: true }; };
    const result = await kit(config, new FakeRobot().binding(config), { smoke: false, capabilityProbes: { telemetry: probe }, protocolProbes: { ros2: probe } });
    expect(calls).toBe(0);
    expect(gate(result, "capability_probe:telemetry")).toMatchObject({ status: "unverified", metadata: { source: "not_run" } });
    expect(gate(result, "protocol_probe:ros2")?.summary).toContain("smoke: false runs no probe");
  });

  for (const flag of ["actuatorCommand", "actionGoal", "interrupt", "emergencyStop"] as const) {
    it(`${flag}: its probe can move the robot, so it runs only with smoke: { motion: true }`, async () => {
      const calls: string[] = [];
      const config = { id: `robot-${flag}-motion`, capabilities: only(flag) };
      const probes = { capabilityProbes: { [flag]: () => { calls.push(flag); return { ok: true }; } }, protocolProbes: customProbe };
      const readOnly = await kit(config, new FakeRobot().binding(config), { ...probes, smoke: {} });
      expect(calls).toEqual([]);
      expect(gate(readOnly, `capability_probe:${flag}`)?.summary).toContain("runs only with smoke: { motion: true }");
      const motion = await kit(config, new FakeRobot().binding(config), { ...probes, smoke: { motion: true } });
      expect(calls).toEqual([flag]);
      expect(gate(motion, `capability_probe:${flag}`)?.status).toBe("passed");
    });
  }
});
