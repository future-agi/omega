// `fuseRankedLegs` options: `k` flattens or sharpens RRF, `ties` ranks equal scores, `limit` cuts.
import { fuseRankedLegs, type FusionOptions, type RankedLeg } from "@omega/memory";

export async function main() {
  const legs: RankedLeg[] = [
    { id: "keyword", hits: [{ id: "a", score: 5 }, { id: "b", score: 5 }, { id: "c", score: 2 }] },
    { id: "vector", hits: [{ id: "c", score: 0.9 }, { id: "b", score: 0.4 }] }
  ];
  const settings: Record<string, FusionOptions> = {
    "defaults (rrf, k 60, average)": {},
    "k 1": { k: 1 }, // (1)
    "ties position": { ties: "position" }, // (2)
    "limit 1": { limit: 1 } // (3)
  };
  const fused: Record<string, string[]> = {};
  for (const [label, options] of Object.entries(settings)) {
    fused[label] = fuseRankedLegs(legs, options).map((hit) => `${hit.id}=${hit.score}`);
    console.log(`${label.padEnd(30)} ${fused[label]!.join("  ")}`);
  }
  return fused;
}

if (process.argv[1] === import.meta.filename) await main();
