// From a team's memory to company knowledge: agents propose, a person decides, and only an
// approved candidate is written to the institutional store, with the approver on the record.
import {
  InMemoryMemoryStore,
  MemoryReviewAuthorityError,
  createMemoryPromotionQueue,
  writeInstitutionalMemory
} from "@omega/memory";

export async function main() {
  const queue = createMemoryPromotionQueue();
  const knowledge = new InMemoryMemoryStore();
  const rule = "Vendor invoices above 50,000 USD need a second approver.";

  queue.propose({ content: rule, proposedBy: { kind: "agent", id: "ap-bot" } }); // (1)
  const candidate = queue.propose({
    content: "vendor invoices above 50,000 USD need  a second approver.",
    proposedBy: { kind: "agent", id: "audit-bot" },
    evidence: { sample: "3 of 40 invoices over 50,000 USD had one approver" }
  });
  console.log(`${candidate.id}: ${candidate.status}, proposed ${candidate.occurrences} times`);

  try {
    const reviewer = { kind: "agent", id: "ap-bot" } as const;
    queue.decide({ candidateId: candidate.id, verdict: "approve", reviewer, authenticatedCaller: { id: reviewer.id } });
  } catch (error) {
    if (!(error instanceof MemoryReviewAuthorityError)) throw error;
    console.log(`agent approval refused: ${error.code}`); // (2)
  }

  const decision = queue.decide({
    candidateId: candidate.id,
    verdict: "approve",
    reviewer: { kind: "human", id: "dana@acme", displayName: "Dana (finance lead)" },
    editedContent: "Vendor invoices above 50,000 USD need a second approver from finance.", // (3)
  authenticatedCaller: { id: "dana@acme" } });
  const tenancy = { orgId: "acme" };
  const record = await writeInstitutionalMemory(knowledge, decision, { tenancy, queue }); // (4)
  const { approvedBy } = record.metadata?.institutional as { approvedBy: { id: string } };
  console.log(`stored: ${record.content}`);
  console.log(`  scope ${record.scope}/${record.orgId}, importance ${record.importance}`);
  console.log(`  approved by ${approvedBy.id}; decision log intact: ${queue.verify().ok}`);
  return { decision, record, receipts: queue.receipts() };
}

if (process.argv[1] === import.meta.filename) await main();
