// RunLocalRsiOptions: `vary`, `evaluate` and `margin`, which decide which variants are kept. The
// genome is one timeout; fitness is the share of five held-out tasks it passes, less a cost.
import { runLocalRsi } from "@omega/core";

const NEEDED_MS = [1000, 1500, 2000, 2500, 3000];
const evaluate = (timeoutMs: number) => // (1)
  NEEDED_MS.filter((needed) => timeoutMs >= needed).length / NEEDED_MS.length - timeoutMs / 100_000;

export async function main() {
  const lines: string[] = [];
  for (const margin of [0, 0.2]) {
    const result = await runLocalRsi([{ id: "seed", genome: 1000, fitness: evaluate(1000) }], {
      rounds: 6,
      evaluate,
      vary: ({ genome }) => [genome - 500, genome + 500], // (2)
      margin, // (3)
      merge: (a) => a, // (4)
      distance: () => 0
    });
    const adopted = result.lineage.nodes().filter((node) => node.kind !== "genesis").length;
    lines.push(
      `margin ${String(margin).padEnd(4)} best ${result.best.genome} ms, fitness ` +
        `${result.initialBest.fitness} -> ${result.best.fitness}, ${adopted} changes adopted`
    );
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
