// Production "Evolution and self-improvement", one pool for a fleet: the model pool, the capability
// plane, the capability registry and the improvement ledger each have a client and a request
// handler. Every node's client talks to one handler, so what one node learns, every node reads.
// Here the handlers are mounted in-process through a fetch adapter; in production you serve them.
// Each handler refuses to start without a caller check, so the fleet shares one token.
import { randomBytes } from "node:crypto";
import {
  OmegaRemoteCapabilityPlane,
  OmegaRemoteCapabilityRegistry,
  OmegaRemoteLedger,
  OmegaRemoteModelPool,
  capabilityHandlerToFetch,
  capabilityPlaneHandlerToFetch,
  createCapabilityPlaneHttpHandler,
  createCapabilityRegistryHttpHandler,
  createEvolutionaryModelPool,
  createInMemoryCapabilityPlane,
  createInMemoryCapabilityRegistry,
  createLedgerHttpHandler,
  createModelPoolHttpHandler,
  createSelfImprovementLedger,
  ledgerHandlerToFetch,
  modelPoolHandlerToFetch
} from "@omega/core";

export async function main() {
  let seed = 3;
  const pool = createEvolutionaryModelPool( // (1)
    ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6", "groq:openai/gpt-oss-120b"],
    { rng: () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32 }
  );
  const token = randomBytes(32).toString("hex"); // (2)
  const fleet = { token, tenantId: "acme", authorize: () => ({ tenantId: "acme" }) }; // every caller here is acme's
  const models = modelPoolHandlerToFetch(createModelPoolHttpHandler(pool, fleet));
  const plane = capabilityPlaneHandlerToFetch(
    createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), fleet), "http://plane.local");
  const registry = capabilityHandlerToFetch(
    createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), fleet),
    "http://registry.local");
  const ledger = ledgerHandlerToFetch(createLedgerHttpHandler(createSelfImprovementLedger(), fleet));

  const node = (name: string) => ({ // (3)
    name,
    models: new OmegaRemoteModelPool({ baseUrl: "http://models.local", fetch: models, token }),
    plane: new OmegaRemoteCapabilityPlane({ baseUrl: "http://plane.local", fetch: plane, token }),
    registry: new OmegaRemoteCapabilityRegistry({
      baseUrl: "http://registry.local", fetch: registry, token
    }),
    ledger: new OmegaRemoteLedger({ baseUrl: "http://ledger.local", fetch: ledger, token })
  });
  const a = node("node-a");
  const b = node("node-b");

  const [, anthropic, groq] = await a.models.models();
  for (const score of [1, 1, 0.8]) await a.models.recordOutcome(anthropic!, score);
  for (const score of [0, 0.2, 0]) await b.models.recordOutcome(groq!, score);
  await a.plane.publish({
    id: "json-repair", goalId: "ingest", name: "json-repair", payload: "repair.mjs", fitness: 0.9
  });
  const parser = { name: "csv-parser", kind: "tool" as const };
  await a.registry.publish({ ...parser, payload: "v1", fitness: 0.6, authorNode: a.name });
  await b.registry.publish({ ...parser, payload: "v2", fitness: 0.9, authorNode: b.name });
  await a.ledger.record({
    component: "tool", target: "csv-parser", change: "v2", metric: "pass", before: 0.5, after: 0.9
  });

  for (const m of await b.models.rankings()) { // (4)
    const odds = m.selectionProbability.toFixed(2);
    const fit = m.fitness.toFixed(2);
    console.log(`${m.id.padEnd(30)} fitness ${fit}, trials ${m.trials}, odds ${odds}`);
  }
  console.log(`node-b picks: ${await b.models.select()}`);
  console.log(`node-b recalls: ${(await b.plane.recall(8)).map((c) => c.id).join(", ")}`);
  const best = await a.registry.get("csv-parser");
  console.log(`node-a gets csv-parser ${best?.payload}, published by ${best?.authorNode}`);
  const [tools] = await b.ledger.summary();
  console.log(`ledger: ${tools?.component}, ${tools?.improvements} change, net ${tools?.netDelta}`);

  const offline = new OmegaRemoteModelPool({ // (5)
    baseUrl: "http://down.local",
    fetch: async () => { throw new Error("connection refused"); }
  });
  const ranked = (await offline.rankings()).length;
  console.log(`offline node: select() -> ${await offline.select()}, rankings -> ${ranked}`);
  return { pool };
}

if (process.argv[1] === import.meta.filename) await main();
