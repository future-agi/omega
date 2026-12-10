// RunLocalRsiOptions: `propagate`, `idgen` and `summaryOf`: where each round's winners go, the ids
// adopted changes get, and the summary recorded on each seed in the lineage.
import { runLocalRsi } from "@omega/core";

const NEEDED_MS = [1000, 1500, 2000];
const evaluate = (timeoutMs: number) =>
  NEEDED_MS.filter((needed) => timeoutMs >= needed).length / NEEDED_MS.length - timeoutMs / 100_000;

export async function main() {
  const published: string[] = [];
  let next = 0;
  const result = await runLocalRsi([{ id: "seed", genome: 1000, fitness: evaluate(1000) }], {
    rounds: 4,
    evaluate,
    vary: ({ genome }) => [genome + 500],
    merge: (a) => a,
    distance: () => 0,
    propagate: (winners) => { // (1)
      published.push(winners.map((w) => `${w.id}=${w.genome}`).join(" "));
    },
    idgen: () => `timeout-v${++next}`, // (2)
    summaryOf: (seed) => `timeout ${seed.genome} ms` // (3)
  });
  const nodes = result.lineage.nodes().map((n) => `${n.id}${n.summary ? ` (${n.summary})` : ""}`);
  const lines = [
    `published each round: ${published.join(", ")}`,
    `lineage: ${nodes.join(", ")}`
  ];
  for (const line of lines) console.log(line);
  return { result, lines };
}

if (process.argv[1] === import.meta.filename) await main();
