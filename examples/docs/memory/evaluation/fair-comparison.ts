/**
 * Compare two configurations fairly: each side draws the same number of configurations, the one
 * reported is chosen on the other conversations (leave-one-conversation-out), and the difference
 * carries its discordant counts and an exact McNemar p-value. The scores are scripted 0/1 outcomes.
 */
import {
  buildFairComparison,
  formatMcNemar,
  type ConfigurationDraw,
  type ScoredQuestion
} from "@omega/memory/eval";

/** Twelve questions from three conversations; `hits` marks the ones a configuration got right. */
function draw(configurationId: string, hits: string): ConfigurationDraw {
  const results: ScoredQuestion[] = [];
  for (let index = 0; index < 12; index += 1) {
    const questionId = `q${String(index + 1).padStart(2, "0")}`;
    const groupId = `conv-${Math.floor(index / 4) + 1}`;
    results.push({ questionId, groupId, score: hits[index] === "1" ? 1 : 0 });
  }
  return { configurationId, results };
}

export async function main() {
  const comparison = buildFairComparison({
    metricName: "recall_all@10",
    ours: {
      side: "store",
      pool: "two context budgets of the hybrid store", // (1)
      draws: [draw("k10", "111110001000"), draw("k20", "000011101100")]
    },
    theirs: {
      side: "baseline",
      pool: "two keyword-only settings", // (2)
      draws: [draw("bm25", "110011001100"), draw("bm25-stem", "101010101010")]
    }
  });
  const { ours, theirs, inSample, heldOut } = comparison;
  console.log(`${comparison.metricName}, n=${comparison.n}, ${comparison.groups} conversations`);
  for (const side of [ours, theirs]) {
    const [fitted, held] = [side.inSampleMean, side.heldOutMean].map((mean) => mean.toFixed(4));
    console.log(`${side.side}: ${side.draws} draws, in-sample ${fitted}, held-out ${held}`); // (3)
  }
  for (const [name, arm] of [["in-sample", inSample], ["held-out", heldOut]] as const) {
    console.log(`${name} ${arm.difference.toFixed(4)}: ${formatMcNemar(arm.paired)}`); // (4)
  }
  return comparison;
}

if (process.argv[1] === import.meta.filename) await main();
