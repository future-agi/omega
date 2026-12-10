// RunLocalRsiOptions: `rounds`, `stopOnConverged` and `keyOf`. A round converges when its variants
// fall into (nearly) one `keyOf` bucket, none beats its parent and no child is kept.
import { runLocalRsi } from "@omega/core";

const evaluate = (timeoutMs: number) => (timeoutMs === 2000 ? 1 : 0.5); // (1)
const toTheSecond = (timeoutMs: number) => String(Math.round(timeoutMs / 1000)); // (2)

export async function main() {
  const cases = {
    "defaults": {},
    "keyOf to the second": { keyOf: toTheSecond },
    "keyOf, no early stop": { keyOf: toTheSecond, stopOnConverged: false } // (3)
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    const result = await runLocalRsi([{ id: "seed", genome: 2000, fitness: 1 }], {
      rounds: 5, // (4)
      evaluate,
      vary: ({ genome }) => [genome - 100, genome + 100],
      merge: (a) => a,
      distance: () => 0,
      ...options
    });
    lines.push(`${label.padEnd(22)}${result.roundsRun} of 5 rounds, best ${result.best.genome} ms`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
