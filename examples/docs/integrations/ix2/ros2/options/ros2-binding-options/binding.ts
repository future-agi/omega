// OmegaRos2RoboticsBindingOptions: the clients become probes. `emergencyStop` and
// `emergencyStopClients` are merged; the other fields label the binding and its transport.
import { createOmegaRos2RoboticsProvider } from "@omega/robotics-ros2-provider";
import { turtlebotClients, type TurtleBotNode } from "../../wrap-clients.ts";

export async function main(node: TurtleBotNode) {
  const provider = createOmegaRos2RoboticsProvider({ id: "turtlebot4" });
  const clients = turtlebotClients(node);

  const plain = provider.createBinding(clients); // (1)
  const labelled = provider.createBinding({
    ...clients,
    id: "tb4-01.binding",
    emergencyStopClients: [
      { id: "bumper-stop", topic: "/bumper_stop", stop: () => node.callService("/bumper_stop") } // (2)
    ],
    supportedEncodings: ["cdr"], // (3)
    evidenceRefs: ["doc:tb4-wiring-review"],
    metadata: { cabinet: "B" }
  });

  for (const binding of [plain, labelled]) {
    const stops = binding.emergencyStopProbes.map((probe) => probe.id).join(" + ");
    const encodings = binding.transportBinding.supportedEncodings.join(", ");
    console.log(`${binding.id}: stops ${stops}; encodings ${encodings}`);
  }
  console.log(`labelled metadata: ${JSON.stringify(labelled.metadata)}`);
  return { plain, labelled };
}
