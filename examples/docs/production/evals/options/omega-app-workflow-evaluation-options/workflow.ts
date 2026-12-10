// OmegaAppWorkflowEvaluationOptions: `agents` for a workflow graph whose agents the app does not
// know, and `maxSupersteps` to cap each run. Every agent runs on the echo model.
import {
  agent,
  agentStep,
  createOmega,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  type WorkflowEvalSuite
} from "@omega/core";

export async function main() {
  const writer = agent({ name: "Writer", instructions: "Draft a reply.", model: "echo" });
  const reviewer = agent({ name: "Reviewer", instructions: "Review the draft.", model: "echo" });
  const reply = defineWorkflow({
    name: "Reply",
    steps: [
      inputStep("ticket"),
      agentStep("draft", writer),
      agentStep("review", reviewer),
      outputStep("done")
    ]
  });
  const app = createOmega({ providers: [echoModel()] }); // (1)

  const suite: WorkflowEvalSuite = {
    id: "reply-flow",
    judges: [
      { kind: "workflow.status" }, // (2)
      { kind: "workflow.agent.sequence", params: { ids: ["writer", "reviewer"], mode: "exact" } }
    ],
    cases: [{ id: "refund", input: "Refund order A-100." }]
  };

  const bundled = await app.evaluateWorkflow(reply, suite); // (3)
  const graphOnly = await app.evaluateWorkflow(reply.workflow, suite); // (4)
  const withAgents = await app.evaluateWorkflow(reply.workflow, suite, {
    agents: [writer, reviewer]
  });
  const capped = await app.evaluateWorkflow(reply, suite, { maxSupersteps: 2 }); // (5)
  return { bundled, graphOnly, withAgents, capped };
}

if (process.argv[1] === import.meta.filename) await main();
