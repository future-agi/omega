// `promoteReplyRanking` and its policy: how many leading asks carry their reply, and whether the
// reply must come from another speaker.
import { promoteReplyRanking, type MemoryReplyPromotionPolicy } from "@omega/memory";

export function main() {
  const ranked = [ // (1)
    { id: "ask-region", content: "Ana: which region should we deploy to?" },
    { id: "ask-approver", content: "Ana: who approves the deploy?" },
    { id: "note", content: "Deploys run from the main branch." },
    { id: "reply-approver", content: "Ana: I think Priya does." },
    { id: "reply-region", content: "Ben: eu-west-1, next to the database." }
  ];
  const next = new Map([["ask-region", "reply-region"], ["ask-approver", "reply-approver"]]);
  const successorOf = (id: string) => next.get(id); // (2)

  const policies: Record<string, MemoryReplyPromotionPolicy> = {
    "defaults": {},
    "anchors 2": { anchors: 2 }, // (3)
    "anchors 2, speaker change": { anchors: 2, requireSpeakerChange: true }, // (4)
    "anchors 0": { anchors: 0 }
  };
  const orders: Record<string, string> = {};
  for (const [label, policy] of Object.entries(policies)) {
    const { ordered } = promoteReplyRanking(ranked, successorOf, policy);
    orders[label] = ordered.map((entry) => entry.id).join(" ");
    console.log(`${label.padEnd(27)}${orders[label]}`);
  }
  return orders;
}

if (process.argv[1] === import.meta.filename) main();
