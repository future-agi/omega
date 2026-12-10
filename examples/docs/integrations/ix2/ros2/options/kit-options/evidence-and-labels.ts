// OmegaRos2RoboticsProviderConformanceKitOptions: the labels and ids on the kit's outputs, a binding
// you built yourself, and what happens with no binding at all.
import {
  createOmegaRos2RoboticsProvider,
  runOmegaRos2RoboticsProviderConformanceKit
} from "@omega/robotics-ros2-provider";
import { turtlebotClients, type TurtleBotNode } from "../../wrap-clients.ts";

export async function main(node: TurtleBotNode) {
  const provider = createOmegaRos2RoboticsProvider({ id: "turtlebot4" });
  const kit = await runOmegaRos2RoboticsProviderConformanceKit({
    id: "turtlebot4",
    binding: provider.createBinding(turtlebotClients(node)), // (1)
    checkedAt: "2026-09-25T09:00:00.000Z", // (2)
    releaseEvidence: {
      id: "tb4-01-conformance",
      uri: "s3://evidence/tb4-01/robotics.report.json",
      metadata: { ciRun: "8812" }
    },
    proofReceipt: { surface: "warehouse-robots", evidenceRefs: { ci: ["run:8812"] } }, // (3)
    packageId: "@acme/tb4-ros2",
    adapterFamily: "turtlebot",
    metadata: { site: "warehouse-3" }
  });
  const { releaseEvidence, proofReceipt } = kit;
  const { id, status, uri } = releaseEvidence;
  console.log(`evidence ${id}: ${status}, uri ${uri}`);
  console.log(`  fingerprint ${/^[0-9a-f]{64}$/.test(releaseEvidence.fingerprint ?? "") ? "a sha256 of the report" : releaseEvidence.fingerprint}`);
  const { ciRun, package: pkg } = releaseEvidence.metadata ?? {};
  console.log(`  metadata ciRun ${ciRun}, package ${pkg}`);
  console.log(`receipt surface ${proofReceipt.surface}, generated ${proofReceipt.generatedAt}`);
  console.log(`summary package ${kit.summary.package}, family ${kit.summary.adapterFamily}`);

  const unbound = await runOmegaRos2RoboticsProviderConformanceKit({ id: "turtlebot4" }); // (4)
  const present = unbound.report.gates.find((gate) => gate.id === "binding_present");
  console.log(`no binding: ${unbound.status}, binding_present ${present?.status}`);
  return { kit, unbound };
}
