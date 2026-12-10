// Options example: CreateOmegaDurableTaskMemoryWriteCompensatorInput. The compensator restores the
// snapshot a memory write took first. Here the bundle comes from the apply receipt, not a store.
import {
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  applyOmegaDurableTaskMemoryWriteStep,
  compensateOmegaDurableTaskEpoch,
  createContextLease,
  createOmegaDurableTaskMemoryWriteCompensator
} from "@omega/core";

const at = "2026-09-25T09:00:00.000Z";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const notes = await memory.createBlock({
    label: "release notes", content: "", scope: "agent", agentIds: ["writer"]
  });
  const lease = createContextLease({ id: "lease-notes", issuer: { id: "lead" },
    holder: { id: "writer", agentId: "writer" }, refs: [{ kind: "memory", id: notes.id }],
    permissions: ["write_back"], createdAt: at });
  const epoch = { taskId: "release", epochId: "mon", journal };
  const write = { ...epoch, stepId: "remember", at, memory, lease,
    record: { scope: "agent" as const, agentId: "writer", content: "2.4.0 ships on Thursday.",
      tags: [], importance: 0.8 } };

  const receipt = await applyOmegaDurableTaskMemoryWriteStep(write); // (1)
  const written = (await memory.list()).length;
  const undo = await compensateOmegaDurableTaskEpoch({ ...epoch, at,
    compensate: createOmegaDurableTaskMemoryWriteCompensator({
      memory, // (2)
      rollbackBundles: receipt.rollbackBundle ? [receipt.rollbackBundle] : [], // (3)
      actorAgentId: "lead", // (4)
      metadata: { reason: "wrong release date" }
    })
  });
  const [restore] = await memory.listOperations({ kind: "snapshot.restore" });
  const { journalRecordId, ...recorded } = restore?.metadata ?? {};
  const reapplied = await applyOmegaDurableTaskMemoryWriteStep(write); // (5)
  return {
    written,
    compensated: undo.compensated,
    left: (await memory.list()).length,
    restore: { actorAgentId: restore?.actorAgentId, metadata: recorded,
      ofTheWrite: journalRecordId === receipt.journalRecordId },
    reapplied: `${reapplied.status}: ${reapplied.error}`
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
