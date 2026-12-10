// What a run returns after an approval is rejected: a refused tool call and a rejected workflow gate.
import {
  AgentWorkflowRunner, OmegaRuntime, approvalStep, defineWorkflow, inputStep, outputStep, runAgent, workflowEdge
} from "@omega/core";
import { changePolicy, deploy } from "./smallest-example.ts";

/** A tool call the handler refused: the run goes on, and the call's result carries the refusal. */
export async function toolRejection() {
  const result = await runAgent(
    { name: "Release bot", instructions: "Deploy what you are asked to.", model: "openai:gpt-4o-mini", tools: [deploy] },
    "Deploy 2.4.0 to staging and to prod.",
    { approveTool: changePolicy } // refuses the prod deploy
  );
  const refused = result.toolResults.find((call) => !call.ok)!;
  console.log(JSON.stringify({ ok: refused.ok, error: refused.error, content: refused.content }));
  console.log(JSON.stringify(refused.metadata?.approval));
  console.log(`run has a status field: ${"status" in result}`);
  return refused;
}

/** A required approval step with no branch on its decision: a rejection fails the run. */
export async function workflowRejection() {
  const release = defineWorkflow({
    name: "Release",
    steps: [
      inputStep("request"),
      approvalStep("sign-off", { approvalId: "release-approval" }),
      outputStep("final", { input: { approval: "{{nodes.sign-off}}" } })
    ],
    edges: [workflowEdge("request", "sign-off"), workflowEdge("sign-off", "final")]
  });
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime() });
  const result = await runner.run(release.workflow, {
    input: "2.4.0",
    metadata: { workflowApprovals: { "release-approval": { approved: false, reason: "Prod is frozen." } } }
  });
  const gate = result.steps.find((step) => step.nodeId === "sign-off")!;
  console.log(`status: ${result.status}`);
  console.log(`output: ${JSON.stringify(result.output)}`);
  console.log(`step: ${gate.status} ${JSON.stringify(gate.metadata)}`);
  return result;
}

export async function main() {
  await toolRejection();
  await workflowRejection();
}

if (process.argv[1] === import.meta.filename) await main();
