import { describe, expect, it } from "vitest";
import {
  RuntimeAdapterDispatchRefusedError,
  createOmegaRuntimeAdapterManifest,
  dispatchOmegaRuntimeAdapterBridge,
  pollOmegaRuntimeAdapterInvocationStatus
} from "./index.js";

const manifest = createOmegaRuntimeAdapterManifest({
  id: "runtime_peer",
  kind: "workflow_runtime",
  endpoint: "https://runtime.example.invalid/invoke",
  statusEndpoint: "https://runtime.example.invalid/status/{invocationId}",
  runtimeProtocols: ["a2a"],
  capabilities: ["workflow_run"]
});

function countingFetch() {
  const calls: string[] = [];
  const fetch = async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ status: "running" }), { status: 202 });
  };
  return { calls, fetch: fetch as typeof globalThis.fetch };
}

describe("runtime adapter lifecycle in the library", () => {
  it("dispatch refuses a retired adapter when given its lifecycle, before any request", async () => {
    const { calls, fetch } = countingFetch();

    await expect(
      dispatchOmegaRuntimeAdapterBridge(manifest, { operation: "workflow_run", objective: "x" }, {
        fetch,
        lifecycle: { id: "life_1", status: "retired", reason: "replaced by v2" }
      })
    ).rejects.toBeInstanceOf(RuntimeAdapterDispatchRefusedError);
    expect(calls).toEqual([]);
  });

  it("dispatch goes ahead for an active lifecycle, and without one", async () => {
    const { calls, fetch } = countingFetch();

    await dispatchOmegaRuntimeAdapterBridge(manifest, { operation: "workflow_run", objective: "x" }, {
      fetch,
      lifecycle: { status: "active" }
    });
    await dispatchOmegaRuntimeAdapterBridge(manifest, { operation: "workflow_run", objective: "y" }, { fetch });

    expect(calls).toHaveLength(2);
  });

  it("a blocked poll keeps the invocation's prior status", async () => {
    const credentialed = createOmegaRuntimeAdapterManifest({
      id: "runtime_peer_auth",
      kind: "workflow_runtime",
      endpoint: "https://runtime.example.invalid/invoke",
      statusEndpoint: "https://runtime.example.invalid/status/{invocationId}",
      runtimeProtocols: ["a2a"],
      capabilities: ["workflow_run"],
      credentialBindings: [{ ref: "credential:peer", kind: "bearer", secretRef: { name: "PEER_TOKEN" } }],
      requiredCredentialRefs: ["credential:peer"]
    });
    const { calls, fetch } = countingFetch();
    const running = (await dispatchOmegaRuntimeAdapterBridge(manifest, { operation: "workflow_run", objective: "x" }, { fetch })).invocation;

    const poll = await pollOmegaRuntimeAdapterInvocationStatus(credentialed, running, { fetch });

    expect(calls).toHaveLength(1);
    expect(poll.blocked).toBe(true);
    expect(poll.invocation).toEqual(running);
    expect(poll.invocation.status).toBe(running.status);
  });
});
