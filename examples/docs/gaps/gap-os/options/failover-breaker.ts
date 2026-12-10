// ProviderFailoverOptions and CircuitBreakerOptions: a breaker that opens after two hard failures
// in a window, a failure outside the window that restarts the count, your own rule for what counts
// as hard, device ids that differ from provider ids, and a bad request that is never failed over.
import {
  createDeviceRegistry,
  createProviderFailover,
  type ModelProvider,
  type ModelRequest
} from "@omega/core";

/** A provider you write: it answers from a list of outcomes, one per call. */
export function scriptedProvider(id: string, outcomes: ("ok" | number)[]): ModelProvider {
  return {
    id,
    supports: ["text"],
    async generate(_request: ModelRequest) {
      const next = outcomes.shift() ?? "ok";
      if (next !== "ok") throw Object.assign(new Error(`${id} said ${next}`), { status: next });
      return { content: `answered by ${id}`, toolCalls: [] };
    }
  };
}

export async function main() {
  let clock = Date.parse("2026-09-27T09:00:00Z");
  const device = (name: string) => ({ id: `dev:${name}`, class: "model" as const, name });
  const registry = createDeviceRegistry({ seed: [device("primary"), device("backup")] });
  const primary = scriptedProvider("primary", [503, 503, 503, "ok", 400]);
  const failover = createProviderFailover({
    providers: [primary, scriptedProvider("backup", [])],
    registry,
    deviceIdFor: (provider) => `dev:${provider.id}`, // (1)
    breaker: { failureThreshold: 2, windowMs: 10_000, cooldownMs: 30_000 }, // (2)
    isHardFailure: (error) => (error as { status?: number }).status === 503, // (3)
    now: () => clock // (4)
  });
  const request: ModelRequest = {
    agent: { id: "desk", name: "Desk", instructions: "Answer briefly.", model: failover.id },
    messages: [{ role: "user", content: "status?" }],
    tools: [],
    modalities: ["text"]
  };
  const trail: string[] = [];
  const call = async (label: string) => {
    try {
      const response = await failover.generate(request);
      const breaker = failover.breakerState("primary").state;
      trail.push(`${label}: ${response.content}, primary ${breaker}`);
    } catch (error) {
      trail.push(`${label}: threw ${(error as Error).message}`);
    }
  };
  await call("t=0");
  clock += 20_000; // (5)
  await call("t=20s");
  await call("t=20s again");
  await call("t=20s once more");
  clock += 31_000;
  await call("t=51s");
  await call("t=51s, bad request"); // (6)
  trail.push(`registry: ${registry.list().map((node) => `${node.id}=${node.health}`).join(", ")}`);
  return trail;
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
