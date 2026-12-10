// now and idFactory: the queue's clock and candidate ids. The defaults are the wall clock and a
// per-queue counter, so two queues both start at mpq_0001.
import { createMemoryPromotionQueue } from "@omega/memory";

export async function main() {
  const proposedBy = { kind: "agent", id: "ap-bot" } as const;
  const plain = createMemoryPromotionQueue(); // (1)
  const first = plain.propose({ content: "Close the books on day 3.", proposedBy });
  const second = plain.propose({ content: "Page the lead for P1s.", proposedBy });

  let next = 100;
  const shared = createMemoryPromotionQueue({
    now: () => "2026-09-01T09:00:00.000Z", // (2)
    idFactory: () => `acme-promo-${next++}` // (3)
  });
  const stamped = shared.propose({ content: "Close the books on day 3.", proposedBy });
  const decided = shared.decide({
    candidateId: stamped.id,
    verdict: "reject",
    reviewer: { kind: "human", id: "dana@acme" },
  authenticatedCaller: { id: "dana@acme" } });
  return {
    defaultIds: [first.id, second.id],
    stamped: { id: stamped.id, proposedAt: stamped.proposedAt },
    decided: { status: decided.candidate.status, decidedAt: decided.candidate.decidedAt }
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
