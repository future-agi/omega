// ROS 2 page, minimal example: the read-only conformance check. It reads the sensor and calls the
// service, never sends a goal or triggers the emergency stop, and reports what it proved and what it
// could not.
import { runOmegaRos2RoboticsProviderConformanceKit } from "@omega/robotics-ros2-provider";
import { turtlebotClients, type TurtleBotNode } from "./wrap-clients.ts";

export async function main(node: TurtleBotNode) {
  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    id: "turtlebot4", // (1)
    robotId: "tb4-01",
    namespace: "/tb4",
    domainId: 7,
    bindingOptions: turtlebotClients(node), // (2)
    smoke: { actionProbeIds: [], emergencyStopProbeIds: [] }, // (3)
    requiredActionProbes: 0,
    requiredEmergencyStopProbes: 0
  });

  console.log(`kit: ${kit.status}, ready: ${kit.ready}`); // (4)
  const probes = (status: string) => kit.report.gates
    .filter((gate) => gate.id.includes("_probe:") && gate.status === status)
    .map((gate) => gate.id.split(":")[1]);
  for (const gate of kit.report.gates.filter((g) => !g.id.includes("_probe:"))) console.log(`  ${gate.id.padEnd(28)} ${gate.status}`);
  console.log(`  verified: ${probes("passed").join(", ")}`);
  console.log(`  unverified, no probe: ${probes("unverified").join(", ")}`);
  return kit;
}
