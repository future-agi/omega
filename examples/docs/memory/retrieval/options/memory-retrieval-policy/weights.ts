// The hybrid weights, `kindBoosts` and `minScore`: tune what a match is worth, then set a floor.
// A weight you set also replaces the value the query's strategy law would use.
import { InMemoryMemoryStore, type MemoryRetrievalPolicy } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme", importance: 0.5 } as const;
  await store.put({ ...scope, tags: [], content: "Deploys pause during the December freeze.",
    kind: "procedural" });
  await store.put({ ...scope, tags: [],
    content: "The deploy freeze in December came up at the offsite.",
    kind: "episodic" });

  const policies: Record<string, MemoryRetrievalPolicy> = {
    defaults: { mode: "hybrid", strategy: "off" },
    boosted: { mode: "hybrid", strategy: "off", kindBoosts: { procedural: 2 } }, // (1)
    floored: { mode: "hybrid", strategy: "off", kindBoosts: { procedural: 2 }, minScore: 6 } // (2)
  };
  const ranked: Record<string, string[]> = {};
  for (const [name, retrieval] of Object.entries(policies)) {
    const results = await store.search({
      text: "december deploy freeze",
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval
    });
    ranked[name] = results.map((result) => `${result.score.toFixed(2)}  ${result.record.content}`);
    console.log(`${name}\n  ${ranked[name]!.join("\n  ")}`);
  }
  Object.assign(ranked, await overrideTheLaw());
  return ranked;
}

async function overrideTheLaw() {
  const store = new InMemoryMemoryStore();
  const scope = { scope: "workspace", workspaceId: "acme", importance: 0.5 } as const;
  await store.put({ ...scope, tags: [], content: "Orion ships the billing rewrite." });
  await store.put({ ...scope, tags: [],
    content: "The platform team says the codename is on the wiki and the owner is listed there." });

  const ranked: Record<string, string[]> = { laws: [] };
  for (const [name, retrieval] of [
    ["entity law", { mode: "hybrid" }], // (1)
    ["entity law, entityWeight 9", { mode: "hybrid", entityWeight: 9 }], // (2)
    ["entity law, entityWeight 0", { mode: "hybrid", entityWeight: 0 }]
  ] as const) {
    const results = await store.search({
      text: 'Who is "Orion"? What is the codename on the wiki?',
      scopes: ["workspace"],
      workspaceId: "acme",
      retrieval
    });
    ranked[name] = results.map((result) => `${result.score.toFixed(2)}  ${result.record.content}`);
    ranked.laws!.push(String(results[0]?.strategy?.strategy));
    console.log(`${name}\n  ${ranked[name]!.join("\n  ")}`);
  }
  return ranked;
}

if (process.argv[1] === import.meta.filename) await main();
