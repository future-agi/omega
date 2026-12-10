// Options example: ApplyOmegaDurableTaskMemoryWriteStepInput. applyOmegaDurableTaskMemoryWriteStep
// performs one governed memory write outside an epoch: it names the step and journals it itself.
import {
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  applyOmegaDurableTaskMemoryWriteStep,
  createContextLease,
  type ApplyOmegaDurableTaskMemoryWriteStepInput
} from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const notes = await memory.createBlock({
    label: "release notes", content: "", scope: "agent", agentIds: ["writer"]
  });
  const write: ApplyOmegaDurableTaskMemoryWriteStepInput = {
    taskId: "release", // (1)
    epochId: "2026-09-25",
    stepId: "remember",
    journal, // (2)
    sequence: 3, // (3)
    input: { note: "the 2.4.0 release date" },
    at: "2026-09-25T09:00:00.000Z", // (4)
    memory,
    lease: createContextLease({ issuer: { id: "lead" },
      holder: { id: "writer", agentId: "writer" }, refs: [{ kind: "memory", id: notes.id }],
      permissions: ["write_back"], createdAt: "2026-09-25T08:00:00.000Z",
      expiresAt: "2026-09-25T18:00:00.000Z" }),
    record: { scope: "agent", agentId: "writer", content: "2.4.0 ships on Friday.", tags: [],
      importance: 0.8 }
  };

  const first = await applyOmegaDurableTaskMemoryWriteStep(write);
  const again = await applyOmegaDurableTaskMemoryWriteStep(write); // (5)
  const late = await applyOmegaDurableTaskMemoryWriteStep({ ...write, stepId: "remember-late",
    at: "2026-09-25T19:00:00.000Z" }); // (6)
  const blankTask = await applyOmegaDurableTaskMemoryWriteStep({ ...write, taskId: "" })
    .then((receipt) => receipt.status, (error: Error) => error.message);
  const saved = await journal.get(first.idempotencyKey);
  return {
    first: { status: first.status, replayed: first.replayed, key: first.idempotencyKey,
      bundle: first.rollbackBundle !== undefined, content: first.memoryRecord?.content },
    again: { status: again.status, replayed: again.replayed,
      bundle: again.rollbackBundle !== undefined },
    journal: { status: saved?.status, sequence: saved?.metadata?.["sequence"],
      input: saved?.input, updatedAt: saved?.updatedAt },
    late: `${late.status}: ${late.leaseReview?.issues.join("; ")}`,
    blankTask,
    records: (await memory.list()).length
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
