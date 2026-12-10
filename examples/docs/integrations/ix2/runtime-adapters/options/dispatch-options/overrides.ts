// OmegaRuntimeAdapterBridgeDispatchOptions and OmegaRuntimeAdapterBridgeStatusPollOptions: where the
// call goes, extra headers, a deadline, a fixed clock and the poll method.
import {
  createOmegaRuntimeAdapterManifest,
  dispatchOmegaRuntimeAdapterBridge,
  pollOmegaRuntimeAdapterInvocationStatus
} from "@omega/core";

export async function main(primary: string, standby: string) {
  const manifest = createOmegaRuntimeAdapterManifest({
    id: "incident-summarizer",
    kind: "agent_runtime",
    endpoint: `${primary}/invoke`,
    statusEndpoint: `${primary}/status/{invocationId}`
  });
  const job = { id: "job-1", operation: "agent_run" as const, objective: "Summarize" };

  const moved = await dispatchOmegaRuntimeAdapterBridge(manifest, job, {
    endpoint: `${standby}/invoke`, // (1)
    headers: { "x-request-id": "req-77" }, // (2)
    now: () => "2026-09-25T09:00:00.000Z" // (3)
  });
  console.log(`standby: ${moved.invocation.status}, started ${moved.invocation.startedAt}`);

  const late = await dispatchOmegaRuntimeAdapterBridge(manifest, { ...job, id: "job-2" }, {
    timeoutMs: 200 // (4)
  });
  console.log(`primary with a 200 ms deadline: ${late.invocation.status}`);

  const polled = await pollOmegaRuntimeAdapterInvocationStatus(manifest, moved.invocation, {
    endpoint: `${standby}/status/{invocationId}`,
    method: "POST" // (5)
  });
  console.log(`poll by POST: ${polled.invocation.status}`);
  return { moved, late, polled };
}
