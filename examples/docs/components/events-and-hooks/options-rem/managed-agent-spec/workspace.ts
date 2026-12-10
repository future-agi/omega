// ManagedAgentSpec.workspaceId, tenancy and accountId: a workspace-bound agent runs a task only for
// the account and workspace the host stamped on the task, and its tools see that account as userId.
import { createProviderFromModel, tool } from "@omega/core";
import {
  createAgentLoopExecutor,
  type ManagedAgentSpecInput,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

type NewContext = (
  spec: Partial<ManagedAgentSpecInput>,
  taskMetadata: Record<string, string>
) => Promise<ManagedTaskExecutionContext>;

export async function main(newContext: NewContext) {
  const seenBy: string[] = [];
  const whoAmI = tool({
    name: "who_am_i",
    description: "The account this task runs for.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: (_input, context) => {
      seenBy.push(String(context.userId)); // (1)
      return { account: context.userId ?? null };
    }
  });
  const drive = async (spec: Partial<ManagedAgentSpecInput>, metadata: Record<string, string>) => {
    const executor = createAgentLoopExecutor({
      provider: createProviderFromModel("openai:gpt-4o-mini"),
      buildTools: () => [whoAmI]
    });
    try {
      return (await executor.executeTask(await newContext(spec, metadata))).kind;
    } catch (error) {
      return `refused: ${(error as Error).message}`;
    }
  };

  const bound = { accountId: "account-1", workspaceId: "ws-1" }; // (2)
  const stamp = (account: string, workspace: string) =>
    ({ workspaceAccountId: account, workspaceId: workspace });
  return {
    owner: await drive(bound, stamp("account-1", "ws-1")),
    otherAccount: await drive(bound, stamp("account-2", "ws-1")), // (3)
    shared: await drive({ ...bound, tenancy: "per-caller" }, stamp("account-2", "ws-1")), // (4)
    otherWorkspace: await drive(bound, stamp("account-1", "ws-2")),
    seenBy
  };
}
