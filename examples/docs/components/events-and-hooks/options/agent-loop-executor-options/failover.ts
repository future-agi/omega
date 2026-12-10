// provider, fallbackProviders and deviceRegistry: a hard failure of the first provider moves the
// same call to the next one, and each provider's circuit breaker shows as device health.
import {
  createDeviceRegistry,
  createProviderFromModel,
  InMemoryTraceSink,
  tool
} from "@omega/core";
import {
  createAgentLoopExecutor,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";

export async function main(ctx: ManagedTaskExecutionContext) {
  const primary = createProviderFromModel("openai:gpt-4o-mini");
  const fallback = createProviderFromModel("anthropic:claude-sonnet-4-6");
  const devices = createDeviceRegistry();
  for (const provider of [primary, fallback]) {
    devices.mount({ id: provider.id, class: "model", name: provider.id }); // (1)
  }
  const checkStatus = tool({
    name: "check_status",
    description: "Check an order's status.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } } },
    annotations: { readOnly: true, approval: { mode: "never" } },
    execute: () => ({ status: "packed" })
  });
  const trace = new InMemoryTraceSink();
  const executor = createAgentLoopExecutor({
    provider: primary,
    fallbackProviders: [fallback], // (2)
    deviceRegistry: devices, // (3)
    buildTools: () => [checkStatus],
    trace
  });
  const outcome = await executor.executeTask(ctx);

  for (const event of await trace.list()) {
    if (event.kind !== "model.route.failover") continue;
    const { fromProviderId, toProviderId, fromBreakerState } = event.data;
    console.log(`failover: ${fromProviderId} -> ${toProviderId} (breaker ${fromBreakerState})`);
  }
  const final = outcome.kind === "completed" ? outcome.result.finalMessage?.text : undefined;
  console.log(`outcome: ${outcome.kind}, "${final}"`);
  for (const node of devices.list()) console.log(`device ${node.id}: ${node.health}`);
  return { outcome, devices };
}
