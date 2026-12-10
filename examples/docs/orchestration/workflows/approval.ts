// Stop for a person's sign-off. The approval step makes the run wait; resuming from the waiting
// checkpoint with a decision continues it, and a branch on `output.approved` picks what runs next.
import {
  AgentWorkflowRunner,
  approvalStep,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge
} from "@omega/core";

export async function main() {
  const actions: string[] = [];
  const act = (name: string) =>
    tool({
      name,
      description: `Release step: ${name}.`,
      inputSchema: { version: "string" },
      execute: ({ version }: { version: string }) => {
        actions.push(`${name} ${version}`);
        return { done: name, version };
      }
    });
  const version = { arguments: { version: "{{input.version}}" } };

  const release = defineWorkflow({
    name: "Release",
    outputNodeId: "final",
    steps: [
      inputStep(),
      toolStep("draft", act("draft_notes"), version),
      approvalStep("approval", {
        approvalId: "release-approval", // (1)
        reason: "A release manager signs off before anything ships."
      }),
      toolStep("publish", act("publish_release"), version),
      toolStep("hold", act("hold_release"), version),
      outputStep("final", { input: { approval: "{{nodes.approval}}" } })
    ],
    edges: [
      workflowEdge("input", "draft"),
      workflowEdge("draft", "approval"),
      workflowEdge("approval", "publish", {
        kind: "branch",
        condition: { path: "output.approved", equals: true } // (2)
      }),
      workflowEdge("approval", "hold", { kind: "fallback" }),
      workflowEdge("publish", "final"),
      workflowEdge("hold", "final")
    ]
  });

  const app = createOmega();
  const waiting = await app.runWorkflow(release, { version: "2.4.0" });
  const checkpoint = waiting.checkpoints.at(-1)!; // (3)

  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const decision = { approved: true, reason: "Ship it." };
  const answer = {
    input: { version: "2.4.0" },
    metadata: { workflowApprovals: { "release-approval": decision } } // (4)
  };
  const resumed = await runner.resume(release.workflow, answer, { checkpoint });

  return { waiting, resumed, actions };
}

if (process.argv[1] === import.meta.filename) await main();
