// Test helper for the workflow runtime providers page: a local provider whose handler throws on the
// first job. That request is answered 500 with a failed job, /status reports the same, and the
// provider keeps serving: the next job succeeds.
import { dispatchOmegaRuntimeAdapterBridge, pollOmegaRuntimeAdapterInvocationStatus } from "@omega/core";
import { startOmegaLocalWorkflowRuntimeProvider } from "@omega/workflow-local-provider";

export async function main() {
  let calls = 0;
  const provider = await startOmegaLocalWorkflowRuntimeProvider({
    id: "invoice-batch",
    handler: (request) => {
      calls += 1;
      if (calls === 1) throw new Error("ledger unreachable");
      return { status: "succeeded", output: `Checked ${String(request.input)}.` };
    }
  });
  try {
    const job = (input: string) => ({ operation: "workflow_run", objective: "Check invoices", input }) as const;
    const call = { headers: provider.headers, timeoutMs: 5_000 };
    const failed = (await dispatchOmegaRuntimeAdapterBridge(provider.manifest, job("batch 1"), call)).invocation;
    const polled = (await pollOmegaRuntimeAdapterInvocationStatus(provider.manifest, failed, call)).invocation;
    const next = (await dispatchOmegaRuntimeAdapterBridge(provider.manifest, job("batch 2"), call)).invocation;
    console.log(`first job: ${failed.status}: ${failed.output}`);
    console.log(`status route: ${polled.status}`);
    console.log(`next job: ${next.status}: ${next.output}`);
    return { failed, polled, next };
  } finally {
    await provider.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
