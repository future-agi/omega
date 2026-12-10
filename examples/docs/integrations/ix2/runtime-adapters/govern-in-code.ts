// Runtime adapters page: the lifecycle check the CLI runs before `invoke`, in your own code. The
// bridge call sees only a manifest, so read the latest lifecycle record and check it first.
import {
  FileOmegaRuntimeAdapterRegistry,
  assertRuntimeAdapterDispatchAllowed,
  createOmegaRuntimeAdapterManifest,
  dispatchOmegaRuntimeAdapterBridge,
  isRuntimeAdapterDispatchRefusedError
} from "@omega/core";

export async function main(baseUrl: string, storePath: string) {
  const registry = new FileOmegaRuntimeAdapterRegistry(storePath); // (1)
  const manifest = createOmegaRuntimeAdapterManifest({
    id: "incident-summarizer",
    kind: "agent_runtime",
    endpoint: `${baseUrl}/invoke`
  });

  async function invokeIfAllowed(objective: string) {
    const latest = await registry.latestLifecycle(manifest.id);
    // (2) Throws for a retired or rejected adapter; no record means never governed, so allowed.
    assertRuntimeAdapterDispatchAllowed({
      adapterId: manifest.id,
      ...(latest !== undefined ? { lifecycle: latest.lifecycle } : {})
    });
    const { invocation } = await dispatchOmegaRuntimeAdapterBridge(manifest, {
      operation: "agent_run",
      objective
    });
    await registry.saveInvocation({ invocation, source: "my-service" }); // (3)
    return invocation.status;
  }

  const review = (status: "promoted" | "retired", reviewedAt: string) =>
    registry.saveLifecycle({
      lifecycle: { adapterId: manifest.id, status, reviewedAt, reason: `${status} by ops` }, // (4)
      source: "ops"
    });

  await review("promoted", "2026-09-25T09:00:00.000Z");
  console.log(`promoted: ${await invokeIfAllowed("Summarize the incident")}`);

  await review("retired", "2026-09-25T10:00:00.000Z");
  try {
    await invokeIfAllowed("Summarize again");
  } catch (error) {
    if (!isRuntimeAdapterDispatchRefusedError(error)) throw error;
    console.log(`retired: refused, ${error.code}`); // (5)
  }
  const recorded = await registry.listInvocations({ adapterId: manifest.id });
  console.log(`invocations recorded: ${recorded.length}`);
}
