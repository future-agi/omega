// OmegaRuntimeAdapterBridgeDispatchInput: the job. Everything here goes to the runtime in the
// invocation packet, and the lineage fields tie jobs together in the records.
import { createOmegaRuntimeAdapterManifest, dispatchOmegaRuntimeAdapterBridge } from "@omega/core";

export async function main(baseUrl: string) {
  const manifest = createOmegaRuntimeAdapterManifest({
    id: "incident-summarizer",
    kind: "agent_runtime",
    endpoint: `${baseUrl}/invoke`
  });
  const { invocation } = await dispatchOmegaRuntimeAdapterBridge(manifest, {
    id: "summary-2", // (1)
    operation: "agent_run",
    objective: "Summarize the follow-up",
    input: [{ type: "text", text: "db-2 is back as a replica." }], // (2)
    parentInvocationId: "summary-1", // (3)
    rootInvocationId: "incident-42",
    childInvocationRefs: ["lookup-7"],
    conversationId: "incident-42",
    expectedEvidence: ["trace:summary-2"],
    metadata: { ticket: "OPS-118" } // (4)
  });
  console.log(`${invocation.id}: ${invocation.status}, parent ${invocation.parentInvocationId}`);
  const children = invocation.childInvocationRefs?.join(", ");
  console.log(`  root ${invocation.rootInvocationId}, children ${children}`);
  console.log(`  metadata.ticket ${invocation.metadata?.ticket}`);
  return invocation;
}
