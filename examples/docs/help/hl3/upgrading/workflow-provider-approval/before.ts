import { dispatchOmegaRuntimeAdapterBridge } from "@omega/core";
import { startOmegaGraphWorkflowRuntimeProvider } from "@omega/workflow-graph-provider";
import { shipWorkflow } from "./ship-workflow.ts";

export async function main() {
  const provider = await startOmegaGraphWorkflowRuntimeProvider({ workflow: shipWorkflow });
  try {
    const run = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, {
      operation: "workflow_run",
      objective: "Ship 2.4",
      conversationId: "ship-2.4"
    });
    const resumed = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, {
      operation: "workflow_resume",
      objective: "Approved",
      conversationId: "ship-2.4",
      metadata: { workflowApprovals: { ship: { approved: true } } }
    });
    return [run.invocation.status, resumed.invocation.status];
  } finally {
    await provider.close();
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
