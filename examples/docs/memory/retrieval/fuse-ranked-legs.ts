// fuseRankedLegs merges ranked lists by position (RRF) or by normalised score (linear), and reports
// what each leg contributed to each fused score.
import { fuseRankedLegs, type RankedLeg } from "@omega/memory";

export async function main() {
  const legs: RankedLeg[] = [
    { id: "keyword", hits: [{ id: "a", score: 9 }, { id: "b", score: 8 }, { id: "c", score: 7 }] },
    { id: "vector", hits: [{ id: "c", score: 0.9 }, { id: "a", score: 0.5 }], weight: 2 } // (1)
  ];
  const fused = {
    rrf: fuseRankedLegs(legs), // (2)
    linear: fuseRankedLegs(legs, { method: "linear" }) // (3)
  };
  for (const [method, hits] of Object.entries(fused)) {
    console.log(method);
    for (const hit of hits) {
      const parts = hit.legs.map((leg) => `${leg.leg}@${leg.rank} +${leg.contribution}`).join(" ");
      console.log(`  ${hit.id}  ${hit.score}  ${parts}`);
    }
  }
  return fused;
}

if (process.argv[1] === import.meta.filename) await main();
