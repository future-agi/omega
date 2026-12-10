// DefineWorkflowOptions: `entryNodeIds` and `outputNodeId`. Both have defaults: the first input
// step, and the first output step. With two output steps, the default reads only the first.
import {
  createOmega,
  decisionStep,
  defineWorkflow,
  inputStep,
  outputStep,
  workflowEdge
} from "@omega/core";

const steps = [
  inputStep(),
  decisionStep("check", { input: { ok: "{{input.ok}}" } }),
  outputStep("published", { input: "published" }),
  outputStep("held", { input: "held" })
];
const edges = [
  workflowEdge("input", "check"),
  workflowEdge("check", "published", {
    kind: "branch",
    condition: { path: "output.ok", equals: true }
  }),
  workflowEdge("check", "held", { kind: "fallback" })
];

export async function main() {
  const app = createOmega();
  const byDefault = defineWorkflow({ name: "Publish", steps, edges }); // (1)
  const explicit = defineWorkflow({
    name: "Publish",
    steps,
    edges,
    entryNodeIds: ["input"],
    outputNodeId: "held" // (2)
  });

  return {
    defaultOutputNode: byDefault.workflow.outputNodeId,
    heldByDefault: await app.runWorkflow(byDefault, { ok: false }),
    heldExplicit: await app.runWorkflow(explicit, { ok: false })
  };
}

if (process.argv[1] === import.meta.filename) await main();
