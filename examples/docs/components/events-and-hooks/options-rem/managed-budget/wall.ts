// ManagedBudget: perTask limits one task; the wall-time limit counts the time the task works, so time
// in the queue or paused is not lost, and a resumed task has what its earlier work left of it.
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
      provider: createProviderFromModel("openai:gpt-6-luna"),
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
    waited: await drive({ perTask: { maxWallMs: 60_000 } }, twoMinutesAgo), // (1)
    tooLong: await drive({ perTask: { maxWallMs: 1 } }, now), // (2)
    monthlyOnly: await drive({ monthly: { maxWallMs: 1 } }, now) // (3)
  };
}
