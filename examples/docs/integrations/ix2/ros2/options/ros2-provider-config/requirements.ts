// OmegaRos2RoboticsProviderConfig: requiredEnv, requiredCredentialRefs, requiredSecretRefs,
// evidenceRefs and metadata are recorded in the descriptor. The kit does not check them.
import {
  createOmegaRos2RoboticsProvider,
  runOmegaRos2RoboticsProviderConformanceKit,
  type OmegaRos2RoboticsProviderConfig
} from "@omega/robotics-ros2-provider";

const config: OmegaRos2RoboticsProviderConfig = {
  id: "turtlebot4",
  requiredEnv: ["RMW_IMPLEMENTATION"], // (1)
  requiredCredentialRefs: ["credential:fleet-api"],
  requiredSecretRefs: ["secret:fleet-token"],
  evidenceRefs: ["doc:tb4-wiring-review"], // (2)
  metadata: { site: "warehouse-3" } // (3)
};

export async function main() {
  const { descriptor } = createOmegaRos2RoboticsProvider(config).adapter;
  console.log(`requiredEnv: ${descriptor.requiredEnv?.join(", ")}`);
  console.log(`credential refs: ${descriptor.requiredCredentialRefs?.join(", ")}`);
  console.log(`secret refs: ${descriptor.requiredSecretRefs?.join(", ")}`);
  console.log(`evidence refs: ${descriptor.evidenceRefs?.join(", ")}`);
  console.log(`descriptor metadata.site: ${descriptor.metadata?.site}`);

  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    ...config,
    smoke: false,
    requireBinding: false
  });
  const onDescriptor = kit.report.descriptor.metadata?.site ?? "not set";
  console.log(`through the kit: report ${kit.report.metadata?.site}, descriptor ${onDescriptor}`); // (4)
  return { descriptor, kit };
}

if (process.argv[1] === import.meta.filename) await main();
