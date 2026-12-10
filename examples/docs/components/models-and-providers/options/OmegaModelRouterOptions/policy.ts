// The order a router tries its routes in, under each policy. Each route carries the numbers the
// weighted policies score: priority, cost, latencyMs and quality. The routes are keyless echo models,
// so the script runs with no key; the trace says how the router ranked them.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { echoModel, InMemoryTraceSink, modelRouter, runAgent, type OmegaModelRouterPolicy } from "@omega/core";

export const ROUTES = [
  { provider: echoModel("large"), cost: 20, latencyMs: 2000, quality: 9 },
  { provider: echoModel("medium"), cost: 5, latencyMs: 800, quality: 6 },
  { provider: echoModel("small"), cost: 1, latencyMs: 300, quality: 2, priority: 1 }
];

export const POLICIES: readonly (OmegaModelRouterPolicy | undefined)[] = [
  undefined,
  "balanced",
  "prefer-low-cost",
  "prefer-low-latency",
  "prefer-high-quality",
  "prefer-capable",
  { id: "quality-per-dollar", qualityWeight: 1, costWeight: 0.5 }
];

export async function ranking(policy: OmegaModelRouterPolicy | undefined): Promise<unknown> {
  const router = modelRouter({ id: "picker", providers: ROUTES, ...(policy ? { policy } : {}) });
  const trace = new InMemoryTraceSink();
  const helper = { name: "Helper", instructions: "Answer.", model: router.id };
  await runAgent(helper, "hi", { providers: [router], trace });
  const responded = trace.events.find((event) => event.kind === "model.responded");
  return responded?.data.modelRouter;
}

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  for (const policy of POLICIES) {
    const route = (await ranking(policy)) as { policyId: string; rankedProviderIds: string[] };
    const label = policy === undefined ? `(default: ${route.policyId})` : JSON.stringify(policy);
    lines.push(`${label.padEnd(64)} ${route.rankedProviderIds.join(" > ")}`);
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
