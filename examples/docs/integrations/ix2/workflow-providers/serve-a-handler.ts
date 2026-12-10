// Workflow runtime providers page, minimal example: serve your own job behind the bridge with
// @omega/workflow-local-provider, call it once, and read the job back from the status route.
import {
  dispatchOmegaRuntimeAdapterBridge,
  pollOmegaRuntimeAdapterInvocationStatus
} from "@omega/core";
import { startOmegaLocalWorkflowRuntimeProvider } from "@omega/workflow-local-provider";

export async function main() {
  const provider = await startOmegaLocalWorkflowRuntimeProvider({
    id: "invoice-batch", // (1)
    handler: async (request) => ({ // (2)
      status: "succeeded",
      output: `Checked ${String(request.input)}: 3 invoices, 1 flagged.`,
      artifactRefs: [`report:${request.id}`]
    })
  });
  try {
    const job = {
      id: "batch-2026-09-25",
      operation: "workflow_run",
      objective: "Check today's invoices",
      input: "batch 2026-09-25"
    } as const;
    const call = { headers: provider.headers }; // (3)
    const { invocation } = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, job, call);
    console.log(`run: ${invocation.status}: ${invocation.output}`);
    // (4) The same job, read back through the status route.
    const polled = await pollOmegaRuntimeAdapterInvocationStatus(provider.manifest, invocation, call);
    const { status, artifactRefs } = polled.invocation;
    console.log(`status route: ${status}, artifacts ${artifactRefs}`);
    return { provider, invocation, polled };
  } finally {
    await provider.close(); // (5)
  }
}

if (process.argv[1] === import.meta.filename) await main();
