// AgentWorkflowRunInput: `metadata` reaches every step. A duration budget in it, in the workflow's
// metadata or in a step's config is handed to tool steps as `subagentBudget`; the smallest wins.
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep
} from "@omega/core";

export async function main() {
  const report = tool({
    name: "report_budget",
    description: "Report the budget the step was given.",
    inputSchema: {},
    execute: (_input: object, context) => ({
      budget: context.metadata?.subagentBudget ?? null,
      workflow: context.metadata?.workflow ?? null
    })
  });
  const flow = defineWorkflow({
    name: "Budgets",
    metadata: { budget: { maxDurationMs: 120_000 } }, // (1)
    steps: [
      inputStep(),
      toolStep("fetch", report, { arguments: {}, config: { timeoutMs: 30_000 } }), // (2)
      outputStep("final", { inputFrom: "nodes.fetch.content" })
    ]
  });

  const tools = new ToolRegistry().register(report);
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }) });
  const run = await runner.run(flow.workflow, {
    input: null,
    metadata: { workflowBudget: { maxDurationMs: 60_000 } } // (3)
  });
  return run.output;
}

if (process.argv[1] === import.meta.filename) await main();
