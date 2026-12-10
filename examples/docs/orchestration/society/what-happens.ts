// Societies: choosing a result. selectBid awards a subtask by contract-net rules, consensus tallies
// weighted votes, and weightedFusion joins answers by confidence. All three are pure functions.
import { consensus, selectBid, weightedFusion, type SocietyBid } from "@omega/core";

const bid = (agentId: string, cost: number, confidence: number): SocietyBid =>
  ({ agentId, cost, confidence, subtaskId: "summarize" });

export const BID_CASES: readonly [string, SocietyBid[], Map<string, number>?][] = [
  ["lowest cost wins", [bid("ana", 3, 0.9), bid("cy", 2, 0.4)]],
  ["tie on cost: higher confidence", [bid("ana", 2, 0.6), bid("cy", 2, 0.8)]],
  [
    "tie on cost: less-loaded first",
    [bid("ana", 2, 0.6), bid("cy", 2, 0.8)],
    new Map([["cy", 2]]) // (1)
  ],
  ["full tie: first seen", [bid("ana", 2, 0.8), bid("cy", 2, 0.8)]]
];

export async function main(): Promise<string[]> {
  const lines = ["selectBid"];
  for (const [label, bids, awardedLoad] of BID_CASES) {
    const winner = selectBid(bids, awardedLoad ? { awardedLoad } : undefined); // (2)
    lines.push(`  ${label}: ${winner.agentId}`);
  }
  const votes = [
    { agentId: "ana", approve: true },
    { agentId: "cy", approve: true },
    { agentId: "raj", approve: false, weight: 1.5 } // (3)
  ];
  lines.push("consensus");
  lines.push(`  majority: ${consensus(votes, "majority")}`);
  lines.push(`  byzantine: ${consensus(votes, "byzantine")}`);
  const fused = weightedFusion([
    { agentId: "ana", value: "Draft A", confidence: 0.4 },
    { agentId: "cy", value: "Draft B", confidence: 0.9 }
  ]);
  lines.push(`weightedFusion: ${JSON.stringify(fused)}`); // (4)
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
