// `joinCompleteRanking` and its budget: how many anchors, how many completions each, how deep.
import { joinCompleteRanking, type MemoryJoinCompletionPolicy } from "@omega/memory";

const candidate = (id: string, words: string) => ({ id, tokens: new Set(words.split(" ")) });

export function main() {
  const ranked = [ // (1)
    candidate("owner", "billing service owned payments"),
    candidate("dashboards", "billing service dashboards"),
    candidate("restarts", "billing service restarts"),
    candidate("engineer", "engineer payments priya"),
    candidate("oncall", "oncall rota payments")
  ];
  const query = new Set(["billing", "service", "engineer", "oncall"]);
  const weights: Record<string, number> = { engineer: 2, oncall: 1.5, payments: 1 };
  const weightOf = (token: string) => weights[token] ?? 0; // (2)

  const policies: Record<string, MemoryJoinCompletionPolicy> = {
    "defaults": {},
    "completions 1": { completions: 1 }, // (3)
    "anchors 1, completions 1": { anchors: 1, completions: 1 },
    "poolSize 3": { poolSize: 3 }, // (4)
    "anchors 0": { anchors: 0 },
    "completions -1": { completions: -1 } // (5)
  };
  const orders: Record<string, string> = {};
  for (const [label, policy] of Object.entries(policies)) {
    const { ordered, completions } = joinCompleteRanking(ranked, query, weightOf, policy);
    orders[label] = ordered
      .map((entry) => {
        const join = completions.get(entry.id);
        return join === undefined ? entry.id : `${entry.id}(+${join.addedWords.join(",")} for ${join.completes})`;
      })
      .join(" ");
    console.log(`${label.padEnd(26)}${orders[label]}`);
  }
  return orders;
}

if (process.argv[1] === import.meta.filename) main();
