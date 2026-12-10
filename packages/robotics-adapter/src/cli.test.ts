import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createOmegaRoboticsProviderAdapter,
  OMEGA_ROBOTICS_ADAPTER_KIT_PROTOCOL,
  type OmegaRoboticsCapabilityProbes
} from "./index.js";
import {
  roboticsProviderKitCli,
  runRoboticsProviderKitExport
} from "./cli.js";

const standIn = () => ({ ok: true, summary: "stand-in for the robot's own check" });
/** The five flags the smoke step also calls need their own probes: these call the binding's clients and judge the answers. */
const clientProbes: OmegaRoboticsCapabilityProbes = {
  sensorStream: async ({ binding }) => ({ ok: Object.keys((await binding!.sensorProbes[0]!.read()).payload).length > 0 }),
  serviceCall: async ({ binding }) => ({ ok: Object.keys(await binding!.serviceProbes[0]!.call()).length > 0 }),
  actionGoal: async ({ binding }) => ({ ok: (await binding!.actionProbes[0]!.sendGoal()).accepted === true }),
  actuatorCommand: async ({ binding }) => ({ ok: (await binding!.actionProbes[0]!.sendGoal()).accepted === true }),
  emergencyStop: async ({ binding }) => ({ ok: (await binding!.emergencyStopProbes[0]!.stop("conformance probe"))?.stopped === true })
};

describe("omega-robotics-provider-kit cli", () => {
  it("runs exported kit options through the reusable robotics provider conformance kit", async () => {
    const provider = createOmegaRoboticsProviderAdapter({
      id: "cli-warehouse-arm",
      provider: "ros2",
      robotId: "warehouse-arm-1",
      runtime: "ros2-node",
      protocols: ["ros2", "dds"],
      sensorModalities: ["event", "video"],
      actuatorModalities: ["event"],
      serviceModalities: ["event", "text"],
      capabilities: {
        sensorStream: true,
        actuatorCommand: true,
        serviceCall: true,
        actionGoal: true,
        binaryFrames: true,
        multimodalInput: true,
        multimodalOutput: true,
        emergencyStop: true,
        auth: true,
        sandbox: true,
        proofReceipt: true
      },
      metadata: {
        concreteProviderPackage: "@omega/robotics-cli-fixture",
        adapterFamily: "ros2"
      }
    });
    const binding = provider.createBinding({
      sensorProbes: [sensorProbe()],
      serviceProbes: [serviceProbe()],
      actionProbes: [actionProbe()],
      emergencyStopProbes: [emergencyStopProbe()]
    });

    const result = await runRoboticsProviderKitExport(() => ({
      provider,
      binding,
      requiredProtocols: ["ros2"],
      requiredCapabilities: ["streaming", "binary_frame", "multimodal_input", "multimodal_output", "auth_binding", "sandbox", "proof_receipt"],
      requiredModalities: ["event", "video", "text"],
      requireBinding: true,
      requiredSensorProbes: 1,
      requiredServiceProbes: 1,
      requiredActionProbes: 1,
      requiredEmergencyStopProbes: 1,
      smoke: { motion: true },
      // Client probes for the five flags the smoke step also calls, and stand-ins for the others (see index.test.ts).
      capabilityProbes: { ...clientProbes, binaryFrames: standIn, multimodalInput: standIn, multimodalOutput: standIn, auth: standIn, sandbox: standIn, traceExport: standIn },
      protocolProbes: { ros2: standIn, dds: standIn }
    }), {
      args: [],
      cwd: process.cwd(),
      env: {}
    });

    expect(result.protocol).toBe(OMEGA_ROBOTICS_ADAPTER_KIT_PROTOCOL);
    expect(result.adapterId).toBe("cli-warehouse-arm");
    expect(result.status).toBe("passed");
    expect(result.releaseEvidence.kind).toBe("robotics_provider_conformance");
    expect(result.releaseEvidence.metadata).toMatchObject({
      providerId: "ros2",
      robotId: "warehouse-arm-1",
      package: "@omega/robotics-cli-fixture",
      adapterFamily: "ros2",
      smokeResults: 4,
      emergencyStopProbes: 1
    });
  });

  it("names the unverified gates and exits 1 for a run with a declared capability and no evidence", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-robotics-kit-"));
    const moduleSource = `export default {
  protocol: "${OMEGA_ROBOTICS_ADAPTER_KIT_PROTOCOL}",
  adapterId: "arm", providerId: "ros2", checkedAt: "2026-10-23T00:00:00.000Z", status: "unverified", ready: false,
  report: { id: "r", status: "unverified", gates: [{ id: "capability_probe:telemetry", status: "unverified" }, { id: "protocol_probe:ros2", status: "unverified" }] },
  releaseEvidence: { id: "e", kind: "robotics_provider_conformance", status: "unverified", passed: false },
  proofReceipt: { protocol: "omega-evidence-proof/v0", subject: { kind: "robotics_provider_conformance", id: "arm" } },
  summary: { ready: false }
};\n`;
    let stdout = "";
    const code = await roboticsProviderKitCli(["run", `data:text/javascript;base64,${Buffer.from(moduleSource).toString("base64")}`], {
      cwd: dir,
      env: {},
      stdout: { write(chunk: string) { stdout += chunk; } }
    });
    expect(code).toBe(1);
    expect(stdout).toContain("Robotics provider kit: unverified\n");
    expect(stdout).toContain("Not verified: capability_probe:telemetry, protocol_probe:ros2\n");
  });

  it("loads a kit result module and writes release artifacts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-robotics-kit-"));
    const moduleSource = `export default {
  protocol: "${OMEGA_ROBOTICS_ADAPTER_KIT_PROTOCOL}",
  adapterId: "external-warehouse-arm",
  providerId: "ros2",
  checkedAt: "2026-06-09T00:00:00.000Z",
  status: "passed",
  ready: true,
  report: { id: "report_1", status: "passed" },
  releaseEvidence: { id: "evidence_1", kind: "robotics_provider_conformance", status: "passed", passed: true },
  proofReceipt: { id: "proof_1", protocol: "omega-evidence-proof/v0", subject: { kind: "robotics_provider_conformance", id: "external-warehouse-arm" } },
  summary: { ready: true }
};\n`;
    const modulePath = `data:text/javascript;base64,${Buffer.from(moduleSource).toString("base64")}`;
    let stdout = "";
    const code = await roboticsProviderKitCli([
      "run",
      modulePath,
      "--out",
      "kit.json",
      "--report-out",
      "report.json",
      "--release-evidence-out",
      "release.json",
      "--proof-out",
      "proof.json",
      "--summary-out",
      "summary.json",
      "--json"
    ], {
      cwd: dir,
      env: {},
      stdout: {
        write(chunk: string) {
          stdout += chunk;
        }
      }
    });

    expect(code).toBe(0);
    const payload = JSON.parse(stdout) as {
      readonly action: string;
      readonly files: Record<string, string>;
      readonly status: string;
      readonly ready: boolean;
    };
    expect(payload).toMatchObject({
      action: "robotics-provider-kit.run",
      status: "passed",
      ready: true,
      files: {
        result: "kit.json",
        report: "report.json",
        releaseEvidence: "release.json",
        proofReceipt: "proof.json",
        summary: "summary.json"
      }
    });
    expect(JSON.parse(await readFile(path.join(dir, "kit.json"), "utf8"))).toMatchObject({
      protocol: OMEGA_ROBOTICS_ADAPTER_KIT_PROTOCOL,
      adapterId: "external-warehouse-arm"
    });
    expect(JSON.parse(await readFile(path.join(dir, "release.json"), "utf8"))).toMatchObject({
      kind: "robotics_provider_conformance",
      passed: true
    });
  });
});

function sensorProbe() {
  return {
    id: "depth-camera",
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
    id: "joint-state",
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
