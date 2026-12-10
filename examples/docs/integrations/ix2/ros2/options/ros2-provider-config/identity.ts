// OmegaRos2RoboticsProviderConfig: the identity fields. They describe the robot; the kit records them
// in the descriptor and the evidence, and nothing connects to ROS 2.
import { createOmegaRos2RoboticsProvider } from "@omega/robotics-ros2-provider";

export async function main() {
  const defaults = createOmegaRos2RoboticsProvider(); // (1)
  const named = createOmegaRos2RoboticsProvider({
    id: "turtlebot4",
    name: "Warehouse TurtleBot 4",
    provider: "acme-ros2",
    robotId: "tb4-01", // (2)
    runtime: "ros2-humble",
    endpoint: "ros2://tb4-01.local",
    namespace: "/tb4", // (3)
    domainId: 7,
    domainIdEnv: "TB4_ROS_DOMAIN_ID" // (4)
  });

  for (const { adapter } of [defaults, named]) {
    const { id, name, provider, robotId, runtime, endpoint, requiredEnv } = adapter.descriptor;
    const meta = adapter.descriptor.metadata ?? {};
    console.log(`${id} / ${name} / ${provider}`);
    console.log(`  robot ${robotId ?? "-"}, runtime ${runtime}, endpoint ${endpoint ?? "-"}`);
    console.log(`  namespace ${meta.rosNamespace}, domain ${meta.rosDomainId ?? "-"}`);
    console.log(`  requiredEnv ${requiredEnv?.join(" ")}`);
  }
  return { defaults, named };
}

if (process.argv[1] === import.meta.filename) await main();
