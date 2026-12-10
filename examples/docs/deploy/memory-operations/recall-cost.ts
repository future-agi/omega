// Measure recall latency against the number of records in one scope, on your machine. Every record
// a query admits is scored, so the cost follows the scope's size, not the query. Timings vary
// between runs and machines. From the repository root, with the record counts to measure:
//   node --import tsx examples/docs/deploy/memory-operations/recall-cost.ts 1000 10000 100000
import { performance } from "node:perf_hooks";
import { InMemoryMemoryStore } from "@omega/memory";

const WORDS = ["invoice", "deploy", "kitchen", "rota", "refund", "ticket", "cluster", "staging", "vendor"];
const scope = { scope: "workspace" as const, workspaceId: "acme" };

export interface Cost {
  readonly records: number;
  readonly selectiveP50Ms: number;
  readonly broadP50Ms: number;
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

async function p50(store: InMemoryMemoryStore, text: string, runs: number): Promise<number> {
  const query = { ...scope, text, scopes: ["workspace" as const], limit: 10 };
  await store.search(query);
  const samples: number[] = [];
  for (let n = 0; n < runs; n += 1) {
    const started = performance.now();
    await store.search(query);
    samples.push(performance.now() - started);
  }
  return median(samples);
}

/** Fill one scope with `records` notes, then time a query two notes in nine match, and one all match. */
export async function measure(records: number, runs = 15): Promise<Cost> {
  const store = new InMemoryMemoryStore();
  for (let n = 0; n < records; n += 1) {
    const words = [WORDS[n % WORDS.length], WORDS[(n * 4) % WORDS.length]];
    await store.put({ ...scope, content: `Note ${n} about ${words.join(" ")}.`, tags: [], importance: 0.5 });
  }
  return { records, selectiveP50Ms: await p50(store, "kitchen rota", runs), broadP50Ms: await p50(store, "note", runs) };
}

export async function main(sizes: readonly number[] = [1000, 10000]) {
  const costs: Cost[] = [];
  console.log("records  selective query  broad query");
  for (const records of sizes) {
    const cost = await measure(records);
    costs.push(cost);
    console.log(
      `${String(records).padStart(7)}  ${cost.selectiveP50Ms.toFixed(1).padStart(12)} ms` +
        `  ${cost.broadP50Ms.toFixed(1).padStart(8)} ms`
    );
  }
  return costs;
}

if (process.argv[1] === import.meta.filename) {
  const sizes = process.argv.slice(2).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  await main(sizes.length > 0 ? sizes : undefined);
}
