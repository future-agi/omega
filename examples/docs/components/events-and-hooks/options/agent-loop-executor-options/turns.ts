// maxTurns, trace and onControllerReceipt: a model that keeps calling tools gets maxTurns working
// turns, then one request with tools turned off, in which it must answer.
import {
  createProviderFromModel,
  InMemoryTraceSink,
  tool,
  type CanonicalAgentControllerReceipt
} from "@omega/core";
import {
  createAgentLoopExecutor,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

export async function main(ctx: ManagedTaskExecutionContext) {
  const checkStatus = tool({
    name: "check_status",
    description: "Check an order's status.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: () => ({ status: "packed" })
  });
  const trace = new InMemoryTraceSink();
  const receipts: CanonicalAgentControllerReceipt[] = [];
  const executor = createAgentLoopExecutor({
    provider: createProviderFromModel("openai:gpt-4o-mini"),
    buildTools: () => [checkStatus],
    maxTurns: 2, // (1)
    trace, // (2)
    onControllerReceipt: (receipt) => receipts.push(receipt) // (3)
  });
  const outcome = await executor.executeTask(ctx);

  for (const event of await trace.list()) {
    if (event.kind !== "model.requested") continue;
    const { turn, toolCount, toolChoice } = event.data;
    const choice = toolChoice === undefined ? "" : `, toolChoice ${toolChoice}`;
    console.log(`request for turn ${turn}: ${toolCount} tool offered${choice}`);
  }
  const final = outcome.kind === "completed" ? outcome.result.finalMessage?.text : undefined;
  console.log(`outcome: ${outcome.kind}, "${final}"`);
  const { turns } = receipts[0]!.identity.scheduling;
  console.log(`controller receipts: ${receipts.length}, maxTurns ${turns.maxTurns}`);
  return { outcome, receipts, trace };
}
