// The four client shapes. With `motion` set, the kit calls each one once in its smoke step and stores
// what it returns; `request` and `goal` are what the kit sends when it calls a service or an action.
import {
  runOmegaRos2RoboticsProviderConformanceKit,
  type OmegaRos2ActionClient,
  type OmegaRos2EmergencyStopClient,
  type OmegaRos2SensorSubscription,
  type OmegaRos2ServiceClient
} from "@omega/robotics-ros2-provider";
import type { TurtleBotNode } from "../../wrap-clients.ts";

export async function main(node: TurtleBotNode) {
  const lidar: OmegaRos2SensorSubscription = {
    id: "scan",
    topic: "/scan",
    modality: "event",
    binary: true, // (1)
    metadata: { frame: "base_scan" },
    read: () => ({ payload: { beams: 360 }, binaryBytes: 2880, topicId: "/tb4/scan" })
  };
  const battery: OmegaRos2ServiceClient = {
    id: "battery",
    service: "/battery_state",
    request: { detail: "full" }, // (2)
    call: (request) => node.callService("/battery_state", request)
  };
  const dock: OmegaRos2ActionClient = {
    id: "dock",
    action: "/dock",
    goal: { station: 1 }, // (3)
    sendGoal: (goal) => node.sendGoal("/dock", goal ?? {})
  };
  const halt: OmegaRos2EmergencyStopClient = {
    action: "/stop_motion", // (4)
    stop: (reason) => node.callService("/stop_motion", { reason: reason ?? "" })
  };

  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    id: "turtlebot4",
    bindingOptions: {
      sensorSubscriptions: [lidar],
      serviceClients: [battery],
      actionClients: [dock],
      emergencyStopClients: [halt]
    },
    smoke: { motion: true } // (5)
  });
  for (const result of kit.report.smokeResults) {
    console.log(`${result.kind} ${result.probeId}: ${JSON.stringify(result.output)}`);
  }
  return kit;
}
