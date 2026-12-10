// ManagedBudget: perTask limits one task; the wall-time limit counts from when the task was
// created, so a resumed task has only what is left of it.
import { createProviderFromModel, tool } from "@omega/core";
import {
  createAgentLoopExecutor,
  type ManagedBudget,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

type NewContext = (
  budget: ManagedBudget,
  createdAt: string
) => Promise<ManagedTaskExecutionContext>;

export async function main(newContext: NewContext) {
  const checkStatus = tool({
    name: "check_status",
    description: "Check an order's status.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: () => ({ status: "packed" })
  });
  const drive = async (budget: ManagedBudget, createdAt: string) => {
    const executor = createAgentLoopExecutor({
      provider: createProviderFromModel("openai:gpt-4o-mini"),
      buildTools: () => [checkStatus]
    });
    const outcome = await executor.executeTask(await newContext(budget, createdAt));
    if (outcome.kind === "awaiting_approval") return outcome.kind;
    const { status, failureReason } = outcome.result;
    return failureReason === undefined ? status : `${status}: ${failureReason}`;
  };

  const now = new Date().toISOString();
  const twoMinutesAgo = new Date(Date.now() - 120_000).toISOString();
  return {
    fresh: await drive({ perTask: { maxWallMs: 60_000 } }, now), // (1)
    late: await drive({ perTask: { maxWallMs: 60_000 } }, twoMinutesAgo), // (2)
    monthlyOnly: await drive({ monthly: { maxWallMs: 60_000 } }, twoMinutesAgo) // (3)
  };
}
