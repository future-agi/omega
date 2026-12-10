// OmegaLocalWorkflowRuntimeProviderConfig and the handler's request and response: what the handler
// receives for a job, and what the provider fills in when the answer leaves a field out.
import { dispatchOmegaRuntimeAdapterBridge } from "@omega/core";
import {
  startOmegaLocalWorkflowRuntimeProvider,
  type OmegaLocalWorkflowRuntimeInvocationRequest
} from "@omega/workflow-local-provider";

export async function main() {
  const seen: OmegaLocalWorkflowRuntimeInvocationRequest[] = [];
  const provider = await startOmegaLocalWorkflowRuntimeProvider({
    id: "invoice-batch",
    provider: "acme-billing", // (1)
    name: "Invoice batch",
    version: "1.4.0",
    tags: ["billing"],
    evidenceRefs: ["eval:invoice-smoke"],
    rollbackRef: "rollback:invoice-batch-1.3",
    metadata: { team: "payments" },
    handler: (request) => {
      seen.push(request); // (2)
      return { output: `checked ${request.objective}` }; // (3)
    }
  });
  try {
    const { invocation } = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, {
      id: "batch-7",
      operation: "workflow_run",
      objective: "today's invoices",
      conversationId: "billing-2026-09-25",
      parentInvocationId: "nightly-1",
      expectedEvidence: ["trace:batch-7"],
      metadata: { region: "eu" }
    }, { headers: provider.headers });
    const [request] = seen;
    console.log(`handler got: ${Object.keys(request!).join(", ")}`);
    const { status, artifactRefs, traceRefs } = invocation;
    console.log(`answer: ${status}, artifacts ${artifactRefs}, traces ${traceRefs}`);
    const { manifest } = provider;
    console.log(`manifest: ${manifest.id} ${manifest.version}, family ${manifest.adapterFamily}`);
    console.log(`  tags ${manifest.tags.join(",")}; evidence ${manifest.evidenceRefs.join(",")}`);
    return { provider, request, invocation };
  } finally {
    await provider.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
