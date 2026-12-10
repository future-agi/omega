// verdict, note and editedContent on a decision, and the status and proposedByKind filters of list().
import { MemoryPromotionStateError, createMemoryPromotionQueue } from "@omega/memory";

export async function main() {
  const queue = createMemoryPromotionQueue();
  const dana = { kind: "human", id: "dana@acme", displayName: "Dana", role: "finance" } as const;
  const text = "Refunds above 5,000 USD need a second approver.";
  const rule = queue.propose({ content: text, proposedBy: { kind: "agent", id: "ap-bot" } });
  queue.propose({ content: text.toLowerCase(), proposedBy: { kind: "agent", id: "audit-bot" } });
  queue.propose({ content: "Close the books on day 3.", proposedBy: { kind: "human", id: "lee" } });

  const asked = queue.decide({
    candidateId: rule.id,
    verdict: "request_changes", // (1)
    reviewer: dana, authenticatedCaller: { id: dana.id },
    note: "Say which approver: finance or the requester's manager." // (2)
  });
  const approved = queue.decide({
    candidateId: rule.id,
    verdict: "approve",
    reviewer: dana,
    editedContent: "Refunds above 5,000 USD need a second approver from finance.", // (3)
  authenticatedCaller: { id: dana.id } });
  let again = "allowed";
  try {
    queue.decide({ candidateId: rule.id, verdict: "reject", reviewer: dana, authenticatedCaller: { id: dana.id } }); // (4)
  } catch (error) {
    if (!(error instanceof MemoryPromotionStateError)) throw error;
    again = error.code;
  }
  const reopened = queue.decide({
    candidateId: rule.id,
    verdict: "reopen",
    reviewer: dana,
    note: "The refund policy changed.",
  authenticatedCaller: { id: dana.id } });

  const ids = (list: readonly { id: string; occurrences: number }[]) =>
    list.map((candidate) => `${candidate.id} x${candidate.occurrences}`);
  return {
    asked: {
      status: asked.candidate.status,
      note: asked.receipt.note,
      by: asked.receipt.decidedBy
    },
    approved: {
      status: approved.candidate.status,
      approvedContent: approved.candidate.approvedContent,
      editedContent: approved.receipt.detail?.editedContent
    },
    again,
    reopened: { status: reopened.candidate.status, note: reopened.receipt.note },
    pending: ids(queue.list({ status: "pending" })), // (5)
    fromPeople: ids(queue.list({ proposedByKind: "human" })),
    receipts: queue.receipts().map((receipt) => `${receipt.seq}:${receipt.verdict}`)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
