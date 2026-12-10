// suspend() and resume({ step, resumeData }), ported. A wait step parks the run; resuming its checkpoint
// with a value under the step's resume key continues it, and a branch edge reads that value.
import {
  AgentWorkflowRunner,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  waitStep,
  workflowEdge
} from "@omega/core";

export const sendEmail = tool({
  name: "send_email",
  description: "Send the email.",
  inputSchema: { userEmail: "string" },
  execute: ({ userEmail }: { userEmail: string }) => ({ output: `Email sent to ${userEmail}` })
});

export const testWorkflow = defineWorkflow({
  name: "Send when approved",
  outputNodeId: "final",
  steps: [
    inputStep(),
    waitStep("step-1", { reason: "Waiting for approval." }), // (1)
    toolStep("send", sendEmail, { arguments: { userEmail: "{{input.userEmail}}" } }),
    outputStep("final", { inputFrom: "nodes.send.content" })
  ],
  edges: [
    workflowEdge("input", "step-1"),
    workflowEdge("step-1", "send", {
      kind: "branch", condition: { path: "output.value.approved", equals: true } // (2)
    }),
    workflowEdge("send", "final")
  ]
});

export async function main() {
  const app = createOmega({ tools: [sendEmail] });
  const input = { userEmail: "alex@example.com" };
  const parked = await app.runWorkflow(testWorkflow, input); // (3)

  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const result = await runner.resume(testWorkflow.workflow, {
    input,
    metadata: { workflowResumes: { "step-1": { approved: true } } } // (4)
  }, { checkpoint: parked.checkpoints.at(-1)! });

  console.log(`${parked.status} -> ${result.status}: ${JSON.stringify(result.output)}`);
  return { parked, result };
}

if (process.argv[1] === import.meta.filename) await main();
