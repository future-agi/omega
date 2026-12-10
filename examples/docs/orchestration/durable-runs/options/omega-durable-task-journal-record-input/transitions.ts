// OmegaDurableTaskJournalRecordInput: what a journal stores for one step. The idempotency key is
// the record's identity with the task, epoch, step, kind and input; a save may only move a record
// started -> succeeded or failed, or succeeded -> compensated.
import { FileOmegaDurableTaskJournalStore } from "@omega/core";

export async function main(journalPath = ".omega/journal.json") {
  const journal = new FileOmegaDurableTaskJournalStore(journalPath); // (1)
  const step = {
    taskId: "invoice-2026-09",
    epochId: "run-1",
    stepId: "send",
    idempotencyKey: "invoice-2026-09:send", // (2)
    stepKind: "activity" as const,
    input: { to: "billing@acme.test" }
  };

  const started = await journal.save({
    ...step,
    status: "started",
    createdAt: "2026-09-25T09:00:00.000Z"
  });
  const done = await journal.save({
    ...step,
    status: "succeeded",
    result: { messageId: "M-1" },
    rollbackRefs: { rollbackBundleId: "recall:M-1" }, // (3)
    metadata: { provider: "smtp" },
    updatedAt: "2026-09-25T09:00:02.000Z"
  });

  const refused: string[] = [];
  for (const attempt of [
    { ...step, status: "failed" as const, error: "late timeout" }, // (4)
    { ...step, input: { to: "someone-else@acme.test" }, status: "started" as const } // (5)
  ]) {
    try {
      await journal.save(attempt);
    } catch (error) {
      refused.push((error as Error).message);
    }
  }
  return { started, done, refused, stored: await journal.get(step.idempotencyKey) };
}

if (process.argv[1] === import.meta.filename) await main();
