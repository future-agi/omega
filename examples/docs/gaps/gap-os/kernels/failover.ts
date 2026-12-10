// Provider failover: two model providers mounted as devices, OpenAI first. OpenAI answers 503, so
// the call falls over to Anthropic and the registry marks OpenAI down. While its breaker cools,
// calls skip it; after the cool-down one probe goes back to OpenAI and the device is up again.
import { setTimeout as sleep } from "node:timers/promises";
import {
  createDeviceRegistry,
  createProviderFailover,
  createProviderFromModel,
  deviceSearch,
  runAgent
} from "@omega/core";

export async function main() {
  const primary = createProviderFromModel("openai:gpt-4o-mini");
  const backup = createProviderFromModel("anthropic:claude-sonnet-4-6");
  const registry = createDeviceRegistry({
    seed: [primary, backup].map((provider, priority) => ({
      id: provider.id, // (1)
      class: "model" as const,
      name: provider.id,
      attributes: { priority, vendor: provider.id.split(":")[0]! }
    }))
  });
  registry.onChange((event) => {
    if (event.kind === "health") {
      console.log(`  device ${event.node.id}: ${event.previousHealth} -> ${event.node.health}`);
    }
  });
  const failover = createProviderFailover({
    providers: [primary, backup], // (2)
    registry,
    breaker: { failureThreshold: 1, cooldownMs: 2_000 }, // (3)
    onFailover: ({ fromProviderId, toProviderId }) => {
      console.log(`  failover ${fromProviderId} -> ${toProviderId}`);
    }
  });
  const desk = {
    name: "Status desk",
    instructions: "Answer in one short sentence.",
    model: failover.id, // (4)
    tools: []
  };
  const ask = async (label: string, question: string) => {
    console.log(`${label}:`);
    const result = await runAgent(desk, question, { providers: [failover] });
    const ranked = deviceSearch(registry, "", { class: "model" }).map((hit) => hit.node.id); // (5)
    console.log(`  answer: ${result.content}`);
    console.log(`  models, healthiest first: ${ranked.join(", ")}`);
    return result;
  };

  await ask("call 1, OpenAI returns 503", "Is the billing API up?");
  await ask("call 2, breaker open", "Is the search API up?");
  await sleep(2_100); // (6)
  await ask("call 3, after the cool-down", "Is the login API up?");

  const breakers = failover.breakers().map((b) => `${b.providerId}=${b.state}`);
  console.log(`breakers: ${breakers.join(", ")}`);
  return { failover, registry };
}

if (process.argv[1] === import.meta.filename) await main();
