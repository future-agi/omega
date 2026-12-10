// OmegaRos2RoboticsProviderConfig: what the robot declares (protocols, modalities, capabilities)
// against what the kit requires (requiredProtocols, requiredModalities, requiredCapabilities).
// smoke: false runs no probe, so only the declarations are compared.
import {
  runOmegaRos2RoboticsProviderConformanceKit,
  type OmegaRos2RoboticsProviderConformanceKitOptions
} from "@omega/robotics-ros2-provider";

const CASES: Record<string, Partial<OmegaRos2RoboticsProviderConformanceKitOptions>> = {
  "defaults": {},
  "ros2 only": { protocols: ["ros2"] }, // (1)
  "ros2 only, required": { protocols: ["ros2"], requiredProtocols: ["ros2"] },
  "no stop or interrupt": { capabilities: { emergencyStop: false, interrupt: false } }, // (2)
  "event sensors only": {
    sensorModalities: ["event"], // (3)
    actuatorModalities: ["event"],
    serviceModalities: ["event", "text"]
  },
  "event sensors, required": {
    sensorModalities: ["event"],
    requiredModalities: ["event", "text"],
    requiredCapabilities: ["tool_call", "interrupt"] // (4)
  }
};

export async function main() {
  const results: Record<string, Record<string, string>> = {};
  for (const [label, options] of Object.entries(CASES)) {
    const kit = await runOmegaRos2RoboticsProviderConformanceKit({
      id: "turtlebot4",
      smoke: false,
      requireBinding: false,
      ...options
    });
    const gates = Object.fromEntries(kit.report.gates.map((gate) => [gate.id, gate.status]));
    results[label] = gates;
    const [protocol, capability, modality] = ["protocol", "capability", "modality"].map(
      (kind) => gates[`${kind}_coverage`]
    );
    const summary = `protocol ${protocol}, capability ${capability}, modality ${modality}`;
    console.log(`${label.padEnd(24)} ${summary}`);
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
