// `associateRanking` and its policy: how many leading results seed the channel, and which slots it
// owns.
import { associateRanking, type MemoryLexicalAssociationPolicy } from "@omega/memory";

const candidate = (id: string, words: string) => ({ id, tokens: new Set(words.split(" ")) });

export function main() {
  const ranked = [ // (1)
    candidate("etl", "vega etl nightly"),
    candidate("pricing", "pricing plans"),
    candidate("coffee", "office coffee"),
    candidate("parking", "office parking"),
    candidate("maintenance", "vega maintenance window"),
    candidate("discount", "plans annual discount")
  ];
  const weights: Record<string, number> = { vega: 3, plans: 1, etl: 1, pricing: 1, maintenance: 1 };
  const weightOf = (token: string) => weights[token] ?? 0; // (2)

  const policies: Record<string, MemoryLexicalAssociationPolicy> = {
    "defaults": {}, // (3)
    "anchors 2, period 3": { anchors: 2, period: 3 },
    "anchors 2, period 2": { anchors: 2, period: 2 },
    "anchors 2, period 1": { anchors: 2, period: 1 } // (4)
  };
  const orders: Record<string, string> = {};
  for (const [label, policy] of Object.entries(policies)) {
    const { ordered, associations } = associateRanking(ranked, weightOf, policy);
    orders[label] = ordered
      .map((entry) => {
        const hit = associations.get(entry.id);
        return hit === undefined ? entry.id : `${entry.id}(slot ${hit.slot} via ${hit.via})`;
      })
      .join(" ");
    console.log(`${label.padEnd(21)}${orders[label]}`);
  }
  return orders;
}

if (process.argv[1] === import.meta.filename) main();
