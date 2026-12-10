import {
  InMemoryMemoryStore,
  createMemoryPromotionQueue,
  writeInstitutionalMemory,
  type MemoryReviewer
} from "@omega/memory";

async function refusal(action: () => unknown): Promise<string> {
  try {
    await action();
    return "accepted";
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

export async function main() {
  const queue = createMemoryPromotionQueue();
  const rule = "Vendor invoices above 50,000 USD need a second approver.";
  for (let seen = 0; seen < 30; seen += 1) {
    queue.propose({ content: rule, proposedBy: { kind: "agent", id: "ap-bot" } }); // (1)
  }
  const [candidate] = queue.list();
  const id = candidate!.id;
  console.log(`${queue.list().length} candidate, proposed ${candidate!.occurrences} times`);

  const dana: MemoryReviewer = { kind: "human", id: "dana@acme.example", role: "controller" };
  const refused = {
    "agent approves": await refusal(() => queue.decide({ candidateId: id, verdict: "approve",
      reviewer: { kind: "agent", id: "ap-bot" }, authenticatedCaller: { id: "ap-bot" } })), // (2)
    "person with no id": await refusal(() => queue.decide({ candidateId: id, verdict: "approve",
      reviewer: { kind: "human", id: " " }, authenticatedCaller: { id: " " } }))
  };
  queue.decide({ candidateId: id, verdict: "request_changes", reviewer: dana,
    note: "Say which approver.", authenticatedCaller: { id: dana.id } }); // (3)
  const approved = queue.decide({ candidateId: id, verdict: "approve", reviewer: dana,
    editedContent: "Vendor invoices above 50,000 USD need a second approver from finance.", authenticatedCaller: { id: dana.id } });
  const againRefused = await refusal(() =>
    queue.decide({ candidateId: id, verdict: "reject", reviewer: dana, authenticatedCaller: { id: dana.id } })); // (4)
  const store = new InMemoryMemoryStore();
  const noTenant = await refusal(() => writeInstitutionalMemory(store, approved)); // (5)

  console.log(`refused: ${JSON.stringify({ ...refused, "decide again": againRefused, noTenant })}`);
  console.log(`status: ${approved.candidate.status}, receipt ${approved.receipt.id}`); // (6)
  console.log(`receipts: ${queue.receipts().map((r) => r.verdict).join(", ")}; ` +
    `chain ${JSON.stringify(queue.verify())}`);
  return { candidate, refused, againRefused, noTenant, approved, receipts: queue.receipts() };
}

if (process.argv[1] === import.meta.filename) await main();
