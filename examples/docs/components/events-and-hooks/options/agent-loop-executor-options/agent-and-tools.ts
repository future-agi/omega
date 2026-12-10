// buildTools, dynamicTools, toolPolicy, buildAgentSpec and completionInstructions: which tools a
// managed agent is offered, and what its instructions say.
import { createProviderFromModel, tool } from "@omega/core";
import {
  createAgentLoopExecutor,
  defaultBuildAgentSpec,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

const readOnly = { readOnly: true, approval: { mode: "never" as const } };

export async function main(ctx: ManagedTaskExecutionContext) {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: readOnly,
    execute: () => ({ status: "packed" })
  });
  const cancelOrder = tool({
    name: "cancel_order",
    description: "Cancel an order.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    execute: () => ({ cancelled: true })
  });
  const accountReport = (accountId: string) =>
    tool({
      name: "account_report",
      description: "Summarize this account's open orders.",
      inputSchema: { type: "object", properties: {} },
      annotations: readOnly,
      execute: () => ({ accountId, openOrders: 2 })
    });

  const executor = createAgentLoopExecutor({
    provider: createProviderFromModel("openai:gpt-4o-mini"),
    buildTools: () => [lookupOrder, cancelOrder], // (1)
    dynamicTools: (_spec, context) => [accountReport(context.task.ownerAccountId!)], // (2)
    toolPolicy: (tools) => tools.filter((each) => each.annotations?.readOnly === true), // (3)
    buildAgentSpec: (spec, provider, toolNames) => {
      console.log(`tools offered: ${toolNames.join(", ")}`); // (4)
      return defaultBuildAgentSpec(spec, provider, toolNames);
    },
    completionInstructions: "End with one sentence the customer can act on." // (5)
  });
  const outcome = await executor.executeTask(ctx);
  if (outcome.kind === "completed") {
    for (const step of outcome.result.stepResults) {
      console.log(`${step.command[0]} returned: ${step.outputTail?.stdout}`);
    }
    console.log(`answer: ${outcome.result.finalMessage?.text}`);
  }
  return outcome;
}
