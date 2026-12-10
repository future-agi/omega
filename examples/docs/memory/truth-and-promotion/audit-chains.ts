import {
  OMEGA_MEMORY_REVIEW_GENESIS_HASH,
  createMemoryEventLog,
  createMemoryPromotionQueue,
  createMemoryScopeRef,
  verifyMemoryReviewChain
} from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
  const producer = { id: "ops", source: "user" as const };
  const note = log.append({ kind: "observe", scope, producer,
    content: { text: "Door code 4417." } });
  log.append({ kind: "delete", scope, producer, targetEventId: note.id, reason: "Code changed." });
  const chain = JSON.stringify(log.verifyChain()); // (1)
  console.log(`event log: ${log.list().length} events, chain ${chain}`);

  const queue = createMemoryPromotionQueue({ now: () => "2026-09-25T09:00:00.000Z" });
  const reviewer = { kind: "human" as const, id: "dana@acme.example" };
  for (const content of ["Refunds need a receipt.", "Invoices are due in 30 days."]) {
    const candidate = queue.propose({ content, proposedBy: { kind: "agent", id: "ap-bot" } });
    queue.decide({ candidateId: candidate.id, verdict: "approve", reviewer, authenticatedCaller: { id: reviewer.id } });
  }
  const receipts = queue.receipts();
  const rooted = receipts[0]?.prevHash === OMEGA_MEMORY_REVIEW_GENESIS_HASH; // (2)
  const verified = JSON.stringify(queue.verify());
  console.log(`decision log: ${verified}, starts at the genesis hash: ${rooted}`);

  const edited = receipts.map((receipt, index) =>
    index === 0 ? { ...receipt, verdict: "reject" } : receipt); // (3)
  console.log(`edited verdict: ${verifyMemoryReviewChain(edited).reason}`);
  console.log(`first entry dropped: ${verifyMemoryReviewChain(receipts.slice(1)).reason}`); // (4)
  return { log, receipts };
}

if (process.argv[1] === import.meta.filename) await main();
