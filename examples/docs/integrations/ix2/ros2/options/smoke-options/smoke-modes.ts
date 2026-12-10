// OmegaRoboticsAdapterSmokeOptions and the probe minimums: which probes the kit runs, what the robot
// receives, and the status that earns.
import {
  runOmegaRos2RoboticsProviderConformanceKit,
  type OmegaRos2RoboticsProviderConformanceKitOptions
} from "@omega/robotics-ros2-provider";
import type { OmegaRoboticsProviderConformanceKitResult } from "@omega/robotics-adapter";
import { turtlebotClients, type TurtleBotNode } from "../../wrap-clients.ts";

type Mode = Partial<OmegaRos2RoboticsProviderConformanceKitOptions>;
const noMotion = { actionProbeIds: [], emergencyStopProbeIds: [] };

export const MODES: Record<string, Mode> = {
  "default": {}, // (1)
  "full check": { smoke: { motion: true } }, // (2)
  "no motion, minimums kept": { smoke: noMotion }, // (3)
  "sensor only": {
    smoke: { serviceProbeIds: [] }, // (4)
    requiredServiceProbes: 0,
    requiredActionProbes: 0,
    requiredEmergencyStopProbes: 0
  },
  "no smoke": { smoke: false }, // (5)
  "drill reason": { smoke: { motion: true, emergencyStopReason: "weekly safety drill" } } // (6)
};

export async function main(robotFor: (mode: string) => TurtleBotNode & { log: string[] }) {
  const kits: Record<string, OmegaRoboticsProviderConformanceKitResult> = {};
  for (const [label, mode] of Object.entries(MODES)) {
    const robot = robotFor(label);
    const kit = await runOmegaRos2RoboticsProviderConformanceKit({
      id: "turtlebot4",
      bindingOptions: turtlebotClients(robot),
      ...mode
    });
    console.log(`${label.padEnd(25)} ${kit.status.padEnd(10)} ready ${kit.ready}`);
    console.log(`  robot received: ${robot.log.join(", ") || "nothing"}`);
    kits[label] = kit;
  }
  return kits;
}
