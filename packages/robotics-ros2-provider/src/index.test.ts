import { describe, expect, it } from "vitest";
import {
  createOmegaRos2RoboticsAdapterConfig,
  createOmegaRos2RoboticsBinding,
  createOmegaRos2RoboticsProvider,
  runOmegaRos2RoboticsProviderConformanceKit
} from "./index.js";

const ros2Config = {
  id: "warehouse-arm-ros2",
  name: "Warehouse arm ROS2",
  robotId: "warehouse-arm-1",
  namespace: "/warehouse/arm",
  domainId: 42,
  endpoint: "ros2://warehouse/arm",
  metadata: {
    fleet: "warehouse"
  }
} as const;

describe("@omega/robotics-ros2-provider", () => {
  it("creates a ROS2 robotics descriptor through the provider-neutral adapter layer", () => {
    const config = createOmegaRos2RoboticsAdapterConfig(ros2Config);
    const provider = createOmegaRos2RoboticsProvider(ros2Config);

    expect(config).toMatchObject({
      id: "warehouse-arm-ros2",
      provider: "ros2",
      robotId: "warehouse-arm-1",
      runtime: "ros2-node",
      protocols: ["ros2", "dds"],
      endpoint: "ros2://warehouse/arm",
      requiredEnv: ["ROS_DOMAIN_ID"],
      metadata: {
        adapterFamily: "ros2",
        concreteProviderPackage: "@omega/robotics-ros2-provider",
        rosNamespace: "/warehouse/arm",
        rosDomainId: "42",
        fleet: "warehouse"
      }
    });
    expect(provider.adapter.descriptor).toMatchObject({
      id: "warehouse-arm-ros2",
      protocols: ["ros2", "dds"],
      capabilities: {
        sensorStream: true,
        actionGoal: true,
        serviceCall: true,
        emergencyStop: true,
        sandbox: true
      }
    });
  });

  it("binds ROS2 subscriptions, services, actions, and emergency stop probes", async () => {
    const binding = createOmegaRos2RoboticsBinding(ros2Config, {
      sensorSubscriptions: [depthCameraSubscription()],
      serviceClients: [jointStateService()],
      actionClients: [pickAction()],
      emergencyStop: emergencyStopService(),
      supportedEncodings: ["cdr"],
      metadata: {
        testRun: "ros2-binding"
      }
    });

    expect(binding.transportBinding).toMatchObject({
      family: "continuous_duplex",
      transportProtocol: "ros2",
      runtime: "ros2-node",
      supportedEncodings: ["cdr"],
      metadata: expect.objectContaining({
        provider: "ros2",
        descriptorId: "warehouse-arm-ros2",
        projectionMetadata: expect.objectContaining({
          roboticsBindingId: "warehouse-arm-ros2.transport-binding",
          sensorProbeCount: 1,
          serviceProbeCount: 1,
          actionProbeCount: 1,
          emergencyStopProbeCount: 1
        })
      })
    });
    await expect(Promise.resolve(binding.sensorProbes[0]?.read())).resolves.toMatchObject({
      topicId: "/warehouse/arm/camera/depth",
      binaryBytes: 4096
    });
    await expect(Promise.resolve(binding.serviceProbes[0]?.call())).resolves.toMatchObject({
      ok: true,
      joints: 2
    });
    await expect(Promise.resolve(binding.actionProbes[0]?.sendGoal())).resolves.toMatchObject({
      accepted: true,
      goalId: "pick-1"
    });
    await expect(Promise.resolve(binding.emergencyStopProbes[0]?.stop("operator-check"))).resolves.toMatchObject({
      stopped: true,
      reason: "operator-check"
    });
  });

  it("runs ROS2 provider conformance with package release evidence and proof receipt", async () => {
    const kitOptions = {
      ...ros2Config,
      checkedAt: "2026-06-09T00:00:00.000Z",
      // Motion probes run only when asked for (doc:631).
      smoke: { motion: true },
      bindingOptions: {
        sensorSubscriptions: [depthCameraSubscription()],
        serviceClients: [jointStateService()],
        actionClients: [pickAction()],
        emergencyStop: emergencyStopService()
      }
    };
    // The provider declares ros2 and dds and every capability flag. Only the receipt backs proofReceipt:
    // the five flags the smoke step calls are unverified too until probed (F-L12-01, R1-realtime-kits-b).
    const unprobed = await runOmegaRos2RoboticsProviderConformanceKit(kitOptions);
    expect([unprobed.status, unprobed.ready]).toEqual(["unverified", false]);
    expect(unprobed.releaseEvidence.metadata).toMatchObject({
      unverifiedProtocols: ["ros2", "dds"],
      unverifiedCapabilities: [
        "sensorStream", "actuatorCommand", "serviceCall", "actionGoal", "telemetry", "binaryFrames", "multimodalInput", "multimodalOutput",
        "duplex", "interrupt", "emergencyStop", "orderedDelivery", "auth", "sandbox", "safetyEnvelope", "traceExport"
      ],
      verifiedCapabilities: ["proofReceipt"]
    });

    // The five flags the smoke step calls: probes that call the ROS 2 clients again and judge the answers.
    // The rest are stand-ins for the robot's own checks; capability-probes.test.ts in @omega/robotics-adapter
    // tests the gates.
    const clients = kitOptions.bindingOptions;
    const standIn = () => ({ ok: true, summary: "stand-in for the robot's own check" });
    const result = await runOmegaRos2RoboticsProviderConformanceKit({
      ...kitOptions,
      capabilityProbes: {
        sensorStream: async () => ({ ok: Object.keys((await clients.sensorSubscriptions[0]!.read()).payload).length > 0 }),
        serviceCall: async () => ({ ok: Object.keys(await clients.serviceClients[0]!.call()).length > 0 }),
        actionGoal: async () => ({ ok: (await clients.actionClients[0]!.sendGoal()).accepted === true }),
        actuatorCommand: async () => ({ ok: (await clients.actionClients[0]!.sendGoal()).accepted === true }),
        emergencyStop: async () => ({ ok: (await clients.emergencyStop.stop("conformance probe"))?.stopped === true }),
        ...Object.fromEntries(
          ["telemetry", "binaryFrames", "multimodalInput", "multimodalOutput", "duplex", "interrupt", "orderedDelivery", "auth", "sandbox", "safetyEnvelope", "traceExport"].map((name) => [name, standIn])
        )
      },
      protocolProbes: { ros2: standIn, dds: standIn }
    });

    expect(result).toMatchObject({
      protocol: "omega-robotics-adapter-kit/v0",
      adapterId: "warehouse-arm-ros2",
      providerId: "ros2",
      status: "passed",
      ready: true,
      releaseEvidence: {
        kind: "robotics_provider_conformance",
        status: "passed",
        passed: true,
        metadata: {
          providerId: "ros2",
          robotId: "warehouse-arm-1",
          package: "@omega/robotics-ros2-provider",
          adapterFamily: "ros2",
          protocols: ["ros2", "dds"],
          smokeResults: 4,
          sensorProbes: 1,
          serviceProbes: 1,
          actionProbes: 1,
          emergencyStopProbes: 1
        }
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
    expect(result.summary).toMatchObject({
      package: "@omega/robotics-ros2-provider",
      adapterFamily: "ros2",
      ready: true,
      smokeResults: 4
    });
  });
});

function depthCameraSubscription() {
  return {
    id: "depth-camera",
    topic: "/warehouse/arm/camera/depth",
    modality: "video" as const,
    binary: true,
    read() {
      return {
        topicId: "/warehouse/arm/camera/depth",
        modality: "video" as const,
        binaryBytes: 4096,
        payload: {
          frame: 12,
          encoding: "depth16"
        }
      };
    }
  };
}

function jointStateService() {
  return {
    id: "joint-state",
    service: "/warehouse/arm/get_joint_state",
    request: { joints: ["shoulder", "elbow"] },
    call() {
      return {
        ok: true,
        joints: 2
      };
    }
  };
}

function pickAction() {
  return {
    id: "pick-action",
    action: "/warehouse/arm/pick",
    goal: { objectId: "fixture-block" },
    sendGoal() {
      return {
        accepted: true,
        goalId: "pick-1"
      };
    }
  };
}

function emergencyStopService() {
  return {
    id: "estop-service",
    service: "/warehouse/arm/emergency_stop",
    stop(reason?: string) {
      return {
        stopped: true,
        ...(reason !== undefined ? { reason } : {})
      };
    }
  };
}
