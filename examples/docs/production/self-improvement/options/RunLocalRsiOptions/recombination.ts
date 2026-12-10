// RunLocalRsiOptions: `merge` and `distance`, which cross the most divergent pair of fit variants.
// A child is kept only when it beats both parents.
import { runLocalRsi } from "@omega/core";

interface RetryConfig {
  readonly retries: number;
  readonly timeoutMs: number;
}
const HELD_OUT = [
  { retries: 0, timeoutMs: 1000 },
  { retries: 1, timeoutMs: 1000 },
  { retries: 0, timeoutMs: 2000 },
  { retries: 1, timeoutMs: 2000 },
  { retries: 2, timeoutMs: 3000 }
];
const evaluate = (c: RetryConfig) =>
  HELD_OUT.filter((t) => c.retries >= t.retries && c.timeoutMs >= t.timeoutMs).length /
    HELD_OUT.length - c.retries * 0.01;
const seed = (id: string, genome: RetryConfig) => ({ id, genome, fitness: evaluate(genome) });

export async function main() {
  const seeds = [
    seed("more-retries", { retries: 1, timeoutMs: 1000 }),
    seed("more-retries-copy", { retries: 1, timeoutMs: 1000 }),
    seed("longer-timeout", { retries: 0, timeoutMs: 2000 })
  ];
  const cases = {
    "genome distance": (a: { genome: RetryConfig }, b: { genome: RetryConfig }) => // (1)
      (a.genome.retries === b.genome.retries ? 0 : 0.5) +
      (a.genome.timeoutMs === b.genome.timeoutMs ? 0 : 0.5),
    "distance always 0": () => 0 // (2)
  };
  const lines: string[] = [];
  for (const [label, distance] of Object.entries(cases)) {
    const result = await runLocalRsi(seeds, {
      rounds: 1,
      evaluate,
      vary: () => [], // (3)
      merge: (a, b) => ({ retries: a.retries, timeoutMs: b.timeoutMs }), // (4)
      distance
    });
    const [merged] = result.lineage.mergeNodes();
    const child = merged === undefined
      ? "no child kept"
      : `kept ${JSON.stringify(result.best.genome)} (${merged.parents.join(" + ")})`;
    lines.push(`${label.padEnd(19)}${child}, best fitness ${result.best.fitness}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
