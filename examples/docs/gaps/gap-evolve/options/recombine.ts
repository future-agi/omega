// Options of recombineLineages, selectRecombinationPair and createLineageDag: how a child must
// compare with its parents, how it is named, which pair to cross, and how history is hashed.
import { createHash } from "node:crypto";
import {
  createLineageDag,
  recombineLineages,
  selectRecombinationPair,
  type Lineage,
  type RecombineOptions
} from "@omega/core";

type Config = { retries: number; timeoutMs: number };
const score = (c: Config) => Math.min(c.retries, 2) * 0.2 + Math.min(c.timeoutMs, 2000) / 5000;
const lineage = (id: string, genome: Config): Lineage<Config> =>
  ({ id, genome, fitness: score(genome) });
const differ = (a: Lineage<Config>, b: Lineage<Config>) => // (1)
  (a.genome.retries === b.genome.retries ? 0 : 0.5) +
  (a.genome.timeoutMs === b.genome.timeoutMs ? 0 : 0.5);

export async function main() {
  const population = [
    lineage("retries", { retries: 2, timeoutMs: 500 }),
    lineage("retries-copy", { retries: 2, timeoutMs: 500 }),
    lineage("timeout", { retries: 0, timeoutMs: 2000 })
  ];
  const [a, b] = selectRecombinationPair(population, differ)!; // (2)
  const lines = [`pair: ${a.id} (${a.fitness}) + ${b.id} (${b.fitness})`];

  const merge = (x: Config, y: Config) =>
    [{ retries: x.retries, timeoutMs: y.timeoutMs }, { ...y }];
  const cases: Record<string, Partial<RecombineOptions<Config>>> = {
    "defaults": {},
    "margin 0.4": { margin: 0.4 }, // (3)
    "betterThan 2x": { betterThan: (child, parent) => child >= parent * 2 },
    "childId": { childId: (p, q, i) => `${p.id}x${q.id}-${i}` } // (4)
  };
  for (const [label, options] of Object.entries(cases)) {
    const r = await recombineLineages(a, b, { merge, evaluate: score, ...options });
    const scores = r.candidates.map((c) => c.fitness.toFixed(2)).join(", ");
    const kept = r.kept ? `kept ${r.child!.id}` : "kept nothing";
    lines.push(`${label.padEnd(14)} ${kept} (children scored ${scores})`);
  }

  const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
  for (const hash of [undefined, sha256]) { // (5)
    const dag = createLineageDag(hash === undefined ? {} : { hash });
    dag.add({ id: a.id, parents: [], fitness: a.fitness });
    dag.add({ id: b.id, parents: [], fitness: b.fitness });
    const child = dag.add({ id: "child", parents: [a.id, b.id], fitness: 0.8, meta: { by: "x" } });
    const name = hash === undefined ? "default" : "sha256";
    lines.push(`hash ${name}: ${child.kind}, ${child.hash.length} chars`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
