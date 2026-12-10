// approveTool: the handler that decides gated calls. Without one, every gated call is refused.
import { runAgent, tool, type ToolApprovalHandler } from "@omega/core";

export const closeAccount = tool({
  name: "close_account",
  description: "Close a customer account.",
  inputSchema: { accountId: "string" },
  annotations: { destructive: true }, // (1)
  execute: ({ accountId }: { accountId: string }) => ({ accountId, closed: true })
});

export async function main(approveTool?: ToolApprovalHandler) {
  return runAgent(
    {
      name: "Accounts agent",
      instructions: "Close accounts when asked.",
      model: "openai:gpt-4o-mini",
      tools: [closeAccount]
    },
    "Close account ACC-3.",
    approveTool !== undefined ? { approveTool } : {} // (2)
  );
}

export const approveEverything: ToolApprovalHandler = () => ({ approved: true });

export const brokenHandler: ToolApprovalHandler = () => { // (3)
  throw new Error("approval service unreachable");
};

export const safeHandler: ToolApprovalHandler = async (request, context) => { // (4)
  try {
    return await brokenHandler(request, context);
  } catch (error) {
    const reason = `Could not reach the approver: ${(error as Error).message}.`;
    return { approved: false, reason };
  }
};

if (process.argv[1] === import.meta.filename) await main();
