// `promoteGistRescueRanking` and its policy: the cutoff a record must sit below, how many leading
// results carry a rescue, and the margin a rescued gist must beat.
import { promoteGistRescueRanking, type MemoryGistRescuePolicy } from "@omega/memory";

export function main() {
  const ranked = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id })); // (1)
  const gistScores: Record<string, number> = { a: 0.6, b: 0.7, c: 0.55, d: 0.5, e: 0.3 };
  const gistScoreOf = (id: string) => gistScores[id]; // (2)

  const policies: Record<string, MemoryGistRescuePolicy> = {
    "defaults": {}, // (3)
    "cutoff 3": { cutoff: 3 },
    "cutoff 3, anchors 2": { cutoff: 3, anchors: 2 },
    "cutoff 3, margin": { cutoff: 3, margin: true } // (4)
  };
  const orders: Record<string, string> = {};
  for (const [label, policy] of Object.entries(policies)) {
    const { ordered, rescues } = promoteGistRescueRanking(ranked, gistScoreOf, policy);
    orders[label] = ordered
      .map((entry) => (rescues.has(entry.id) ? `${entry.id}(from #${rescues.get(entry.id)!.fromIndex + 1})` : entry.id))
      .join(" ");
    console.log(`${label.padEnd(21)}${orders[label]}`);
  }
  return orders;
}

if (process.argv[1] === import.meta.filename) main();
