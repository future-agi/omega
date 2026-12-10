import { describe, expect, it } from "vitest";
import {
  createOmegaRoboticsAdapterBinding,
  createOmegaRoboticsAdapterDescriptor,
  createOmegaRoboticsProviderAdapter,
  runOmegaRoboticsAdapterConformance,
  runOmegaRoboticsProviderConformanceKit,
  type OmegaRoboticsCapabilityProbes
} from "./index.js";

const roboticsConfig = {
  id: "warehouse-arm-ros2",
  name: "Warehouse Arm ROS2",
  provider: "ros2",
  robotId: "arm-7",
  runtime: "ros2-node",
  protocols: ["ros2", "dds"],
  sensorModalities: ["event", "video", "audio"],
  actuatorModalities: ["event"],
  serviceModalities: ["event", "text"],
  capabilities: {
    sensorStream: true,
    telemetry: true,
    actuatorCommand: true,
    serviceCall: true,
    actionGoal: true,
    binaryFrames: true,
    multimodalInput: true,
    multimodalOutput: true,
    emergencyStop: true,
    auth: true,
    sandbox: true,
    safetyEnvelope: true,
    proofReceipt: true,
    traceExport: true
  },
  requiredEnv: ["ROS_DOMAIN_ID"],
  evidenceRefs: ["receipt:warehouse-arm-ros2"]
} as const;

/**
 * Stand-in probes for the flags and protocols of `roboticsConfig` that the kit's smoke step does not
 * exercise, for the tests that check a run in which every gate passes. They exercise nothing: what each
 * probe gate does is tested in capability-probes.test.ts, and a real adapter passes probes that call it.
 */
const standIn = () => ({ ok: true, summary: "stand-in for the robot's own check" });

/**
 * Probes for the five flags the smoke step also calls. Each calls the robot through the binding's client
 * and judges its answer, which the smoke step does not: it passes any call that returns. The smoke gates
 * are not evidence for these flags (R1-realtime-kits-b).
 */
const clientProbes: OmegaRoboticsCapabilityProbes = {
  sensorStream: async ({ binding }) => ({ ok: Object.keys((await binding!.sensorProbes[0]!.read()).payload).length > 0, summary: "one sample with a payload" }),
  serviceCall: async ({ binding }) => ({ ok: Object.keys(await binding!.serviceProbes[0]!.call()).length > 0, summary: "the service answered" }),
  actionGoal: async ({ binding }) => ({ ok: (await binding!.actionProbes[0]!.sendGoal()).accepted === true, summary: "the goal was accepted" }),
  actuatorCommand: async ({ binding }) => ({ ok: (await binding!.actionProbes[0]!.sendGoal()).accepted === true, summary: "the arm accepted a motion goal" }),
  emergencyStop: async ({ binding }) => ({ ok: (await binding!.emergencyStopProbes[0]!.stop("conformance probe"))?.stopped === true, summary: "the stop was confirmed" })
};
const standInProbes = {
  capabilityProbes: {
    ...clientProbes,
    ...Object.fromEntries(
      ["telemetry", "binaryFrames", "multimodalInput", "multimodalOutput", "auth", "sandbox", "safetyEnvelope", "traceExport"].map((name) => [name, standIn])
    )
  },
  protocolProbes: { ros2: standIn, dds: standIn }
};

describe("@omega/robotics-adapter", () => {
  it("creates a robotics descriptor and portable transport binding", () => {
    const descriptor = createOmegaRoboticsAdapterDescriptor(roboticsConfig);
    const binding = createOmegaRoboticsAdapterBinding(roboticsConfig, {
      supportedEncodings: ["cbor"],
      sensorProbes: [sensorProbe()],
      serviceProbes: [serviceProbe()],
      actionProbes: [actionProbe()],
      emergencyStopProbes: [emergencyStopProbe()]
    });

    expect(descriptor).toMatchObject({
      id: "warehouse-arm-ros2",
      provider: "ros2",
      protocols: ["ros2", "dds"],
      requiredEnv: ["ROS_DOMAIN_ID"],
      metadata: {
        adapterFamily: "robotics-provider",
        concreteProviderPackage: "@omega/robotics-adapter"
      }
    });
    expect(binding.transportBinding).toMatchObject({
      family: "continuous_duplex",
      transportProtocol: "ros2",
      runtime: "ros2-node",
      supportedEncodings: ["cbor"],
      modalities: ["event", "video", "audio", "text"],
      capabilities: expect.arrayContaining([
        "agent_message",
        "agent_task",
        "tool_call",
        "streaming",
        "binary_frame",
        "multimodal_input",
        "multimodal_output",
        "interrupt",
        "auth_binding",
        "sandbox",
        "proof_receipt"
      ])
    });
  });

  it("runs provider conformance with executable robot smoke evidence", async () => {
    const provider = createOmegaRoboticsProviderAdapter(roboticsConfig);
    const binding = provider.createBinding({
      supportedEncodings: ["cbor"],
      sensorProbes: [sensorProbe()],
      serviceProbes: [serviceProbe()],
      actionProbes: [actionProbe()],
      emergencyStopProbes: [emergencyStopProbe()],
      metadata: { testRun: "robotics-provider-kit" }
    });

    const kitOptions = {
      provider,
      binding,
      checkedAt: "2026-06-09T00:00:00.000Z",
      requiredProtocols: ["ros2"],
      requiredCapabilities: [
        "agent_message",
        "agent_task",
        "tool_call",
        "streaming",
        "binary_frame",
        "multimodal_input",
        "multimodal_output",
        "interrupt",
        "auth_binding",
        "sandbox",
        "proof_receipt"
      ],
      requiredModalities: ["event", "video", "audio", "text"],
      requireBinding: true,
      requiredSensorProbes: 1,
      requiredServiceProbes: 1,
      requiredActionProbes: 1,
      requiredEmergencyStopProbes: 1,
      // Motion probes run only when asked for (doc:631).
      smoke: { motion: true }
    } satisfies Parameters<typeof runOmegaRoboticsProviderConformanceKit>[0];

    // Only the receipt backs proofReceipt; every other declared flag, the five the smoke step calls
    // included, and both protocols are unverified without a probe (F-L12-01, R1-realtime-kits-b).
    const unprobed = await runOmegaRoboticsProviderConformanceKit(kitOptions);
    expect([unprobed.status, unprobed.ready]).toEqual(["unverified", false]);
    expect(unprobed.report.gates.filter((gate) => gate.id.endsWith("_smoke")).map((gate) => gate.status)).toEqual(["passed", "passed", "passed", "passed"]);
    expect(unprobed.report.gates.filter((gate) => gate.status === "unverified").map((gate) => gate.id)).toEqual([
      "capability_probe:sensorStream", "capability_probe:actuatorCommand", "capability_probe:serviceCall", "capability_probe:actionGoal",
      "capability_probe:telemetry", "capability_probe:binaryFrames", "capability_probe:multimodalInput", "capability_probe:multimodalOutput",
      "capability_probe:emergencyStop", "capability_probe:auth", "capability_probe:sandbox", "capability_probe:safetyEnvelope",
      "capability_probe:traceExport", "protocol_probe:ros2", "protocol_probe:dds"
    ]);

    const result = await runOmegaRoboticsProviderConformanceKit({ ...kitOptions, ...standInProbes });
    expect(result).toMatchObject({
      protocol: "omega-robotics-adapter-kit/v0",
      status: "passed",
      ready: true,
      releaseEvidence: {
        kind: "robotics_provider_conformance",
        passed: true
      },
      proofReceipt: {
        status: "passed",
        surface: "robotics-adapter-conformance",
        subject: {
          kind: "robotics_provider_conformance",
          id: "warehouse-arm-ros2"
        }
      }
    });
    expect(result.report.smokeResults.map((item) => [item.kind, item.status])).toEqual([
      ["sensor", "passed"],
      ["service", "passed"],
      ["action", "passed"],
      ["emergency_stop", "passed"]
    ]);
    expect(result.report.gates.find((gate) => gate.id === "no_secret_values")?.status).toBe("passed");
  });

  it("fails closed when required robotics capabilities and probes are missing", async () => {
    const descriptor = createOmegaRoboticsAdapterDescriptor({
      id: "telemetry-only-mqtt",
      provider: "mqtt-bridge",
      protocols: ["mqtt"],
      sensorModalities: ["event"],
      capabilities: {
        sensorStream: true,
        telemetry: true
      }
    });

    const report = await runOmegaRoboticsAdapterConformance({
      descriptor,
      checkedAt: "2026-06-09T00:00:00.000Z",
      requiredProtocols: ["ros2"],
      requiredCapabilities: ["streaming", "binary_frame", "multimodal_input"],
      requiredModalities: ["event", "video"],
      requireBinding: true,
      requiredSensorProbes: 1
    });

    expect(report.status).toBe("failed");
    expect(report.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "protocol_coverage",
        status: "failed"
      }),
      expect.objectContaining({
        id: "capability_coverage",
        status: "failed",
        metadata: expect.objectContaining({
          missingCapabilities: ["binary_frame"]
        })
      }),
      expect.objectContaining({
        id: "modality_coverage",
        status: "failed",
        metadata: expect.objectContaining({
          missingModalities: ["video"]
        })
      }),
      expect.objectContaining({
        id: "binding_present",
        status: "failed"
      })
    ]));
  });
});

describe("robotics smoke safety (doc:631, doc:632)", () => {
  function countingBinding(log: string[], serviceOutput: Record<string, unknown> = { ok: true }) {
    return createOmegaRoboticsAdapterBinding(roboticsConfig, {
      sensorProbes: [{ ...sensorProbe(), read() { log.push("sensor"); return sensorProbe().read(); } }],
      serviceProbes: [{ ...serviceProbe(), call() { log.push("service"); return serviceOutput as never; } }],
      actionProbes: [{ ...actionProbe(), sendGoal() { log.push("action"); return actionProbe().sendGoal(); } }],
      emergencyStopProbes: [{ ...emergencyStopProbe(), stop(reason?: string) { log.push("estop"); return emergencyStopProbe().stop(reason); } }]
    });
  }

  it("the default smoke sends no action goal and triggers no emergency stop", async () => {
    const log: string[] = [];
    const report = await runOmegaRoboticsAdapterConformance({
      descriptor: createOmegaRoboticsAdapterDescriptor(roboticsConfig),
      binding: countingBinding(log),
      checkedAt: "2026-06-09T00:00:00.000Z",
      requiredActionProbes: 1,
      requiredEmergencyStopProbes: 1
    });
    expect(log).toEqual(["sensor", "service"]);
    expect(report.gates.find((gate) => gate.id === "action_smoke")?.status).toBe("skipped");
    expect(report.gates.find((gate) => gate.id === "emergency_stop_smoke")?.status).toBe("skipped");
    // With no goal sent, the declared actionGoal has no evidence (and the probe-only flags have no probe).
    expect(report.gates.find((gate) => gate.id === "capability_probe:actionGoal")?.status).toBe("unverified");
    expect(report.status).toBe("unverified");
  });

  it("smoke.motion runs every action and emergency-stop probe", async () => {
    const log: string[] = [];
    const report = await runOmegaRoboticsAdapterConformance({
      descriptor: createOmegaRoboticsAdapterDescriptor(roboticsConfig),
      binding: countingBinding(log),
      checkedAt: "2026-06-09T00:00:00.000Z",
      smoke: { motion: true }
    });
    expect(log).toEqual(["sensor", "service", "action", "estop"]);
    expect(report.smokeResults.map((result) => result.kind)).toEqual(["sensor", "service", "action", "emergency_stop"]);
  });

  it("redacts a secret-named field in probe output with no forbiddenSubstrings configured", async () => {
    const token = "robot-session-credential-value";
    const report = await runOmegaRoboticsAdapterConformance({
      descriptor: createOmegaRoboticsAdapterDescriptor(roboticsConfig),
      binding: countingBinding([], { ok: true, token, nested: { apiKey: token } }),
      checkedAt: "2026-06-09T00:00:00.000Z"
    });
    expect(JSON.stringify(report)).not.toContain(token);
    const service = report.smokeResults.find((result) => result.kind === "service");
    expect(service?.output).toEqual({ ok: true, token: "[redacted]", nested: { apiKey: "[redacted]" } });
    expect(report.gates.find((gate) => gate.id === "no_secret_values")?.summary).toMatch(/redacted/);
  });

  it("fails the no_secret_values gate when a configured forbidden substring survives in the evidence, and passes when it does not", async () => {
    const secret = "tok-ABCDEF-123456";
    // The secret rides in a field whose NAME gives no hint, so only the configured substring can catch it.
    const leaking = await runOmegaRoboticsAdapterConformance({
      descriptor: createOmegaRoboticsAdapterDescriptor({ ...roboticsConfig, id: `robot-${secret}` }),
      binding: countingBinding([], { ok: true }),
      checkedAt: "2026-06-09T00:00:00.000Z",
      forbiddenSubstrings: [secret, "never-present-value"]
    });
    const gate = leaking.gates.find((g) => g.id === "no_secret_values");
    expect(gate?.status).toBe("failed");
    expect(gate?.metadata).toEqual({ checkedSubstringCount: 2, matchCount: 1 });
    expect(leaking.status).toBe("failed");
    expect(leaking.summary).toMatch(/failed conformance/);

    // A probe that echoes the secret FAILS the gate (the adapter leaked it) but the stored report is redacted.
    const echoing = await runOmegaRoboticsAdapterConformance({
      descriptor: createOmegaRoboticsAdapterDescriptor(roboticsConfig),
      binding: countingBinding([], { ok: true, note: `got ${secret}` }),
      checkedAt: "2026-06-09T00:00:00.000Z",
      forbiddenSubstrings: [secret]
    });
    expect(echoing.gates.find((g) => g.id === "no_secret_values")).toMatchObject({ status: "failed", metadata: { matchCount: 1 } });
    expect(JSON.stringify(echoing)).not.toContain(secret);
    expect(echoing.smokeResults.find((r) => r.kind === "service")?.output).toEqual({ ok: true, note: "got [redacted]" });

    const clean = await runOmegaRoboticsAdapterConformance({
      descriptor: createOmegaRoboticsAdapterDescriptor(roboticsConfig),
      binding: countingBinding([], { ok: true }),
      checkedAt: "2026-06-09T00:00:00.000Z",
      forbiddenSubstrings: [secret]
    });
    expect(clean.gates.find((g) => g.id === "no_secret_values")).toMatchObject({ status: "passed", metadata: { checkedSubstringCount: 1, matchCount: 0 } });
  });
});

function sensorProbe() {
  return {
    id: "camera-depth-topic",
    topic: "/camera/depth",
    modality: "video" as const,
    binary: true,
    read() {
      return {
        topicId: "/camera/depth",
        modality: "video" as const,
        binaryBytes: 4096,
        payload: {
          frame: 1,
          encoding: "depth16"
        }
      };
    }
  };
}

function serviceProbe() {
  return {
    id: "joint-state-service",
    service: "/arm/get_joint_state",
    request: { joints: ["shoulder"] },
    call() {
      return {
        ok: true,
        joints: 1
      };
    }
  };
}

function actionProbe() {
  return {
    id: "pick-goal",
    action: "/arm/pick",
    goal: { objectId: "fixture-block" },
    sendGoal() {
      return {
        accepted: true,
        goalId: "goal-1"
      };
    }
  };
}

function emergencyStopProbe() {
  return {
    id: "estop-controller",
    stop(reason?: string) {
      return {
        stopped: true,
        reason
      };
    }
  };
}
