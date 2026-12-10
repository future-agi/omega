// `resolveRankTies`: reorder only the runs of exactly equal scores, by a finer key you supply.
import { buildMemoryTermSpecificity, resolveRankTies } from "@omega/memory";

export async function main() {
  const specificity = buildMemoryTermSpecificity([
    new Set(["payment", "terms"]),
    new Set(["payment", "net45"]),
    new Set(["payment", "schedule"])
  ]);
  const ranked = [
    { id: "x", score: 4.2, terms: ["payment"] },
    { id: "y", score: 4.2, terms: ["net45"] },
    { id: "z", score: 3, terms: ["terms"] }
  ];
  let modelsBuilt = 0;
  const resolved = resolveRankTies(ranked, {
    scoreOf: (result) => result.score, // (1)
    resolutionOf: () => { // (2)
      modelsBuilt += 1;
      return (result) => result.terms.reduce((sum, term) => sum + specificity.weight(term), 0);
    }
  });
  const untied = resolveRankTies([ranked[0]!, ranked[2]!], {
    scoreOf: (result) => result.score,
    resolutionOf: () => { modelsBuilt += 1; return () => 0; }
  });
  console.log(`resolved: ${resolved.map((result) => result.id).join(" ")}`);
  console.log(`no tie: ${untied.map((result) => result.id).join(" ")}, models built: ${modelsBuilt}`);
  return { resolved, untied, modelsBuilt };
}

if (process.argv[1] === import.meta.filename) await main();
