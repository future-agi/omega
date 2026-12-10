// OmegaRos2RoboticsProviderConformanceKitOptions: forbiddenSubstrings. Probe output is stored in the
// report with secret-named fields and known token shapes redacted; a secret anywhere else stays in the
// evidence unless you name it here.
import { runOmegaRos2RoboticsProviderConformanceKit } from "@omega/robotics-ros2-provider";

const fleetSession = {
  id: "fleet",
  service: "/fleet/session",
  call: () => ({ connected: true, sessionToken: "tok-7f3a91", greeting: "session tok-7f3a91 open" }) // (1)
};

export async function main() {
  for (const forbiddenSubstrings of [[], ["tok-7f3a91"]]) {
    const kit = await runOmegaRos2RoboticsProviderConformanceKit({
      id: "turtlebot4",
      bindingOptions: { serviceClients: [fleetSession] },
      requiredSensorProbes: 0,
      requiredActionProbes: 0,
      requiredEmergencyStopProbes: 0,
      forbiddenSubstrings // (2)
    });
    const gate = kit.report.gates.find((item) => item.id === "no_secret_values")!;
    const stored = JSON.stringify(kit.report.smokeResults[0]?.output);
    const listed = JSON.stringify(forbiddenSubstrings);
    console.log(`forbidden ${listed}: no_secret_values ${gate.status}`);
    console.log(`  report stores ${stored}`); // (3)
  }
}

if (process.argv[1] === import.meta.filename) await main();
