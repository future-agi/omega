// Options example: OmegaDurableTaskMemoryWriteStepSpec.rollbackStore. The step snapshots the store
// before it writes; a compensator can restore that snapshot only if the bundle was kept somewhere.
import {
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryOmegaDurableTaskMemoryRollbackBundleStore,
  compensateOmegaDurableTaskEpoch,
  createContextLease,
  createOmegaDurableTaskMemoryWriteCompensator,
  createOmegaDurableTaskMemoryWriteStep,
  runOmegaDurableTaskEpoch
} from "@omega/core";

const at = "2026-09-25T09:00:00.000Z";

async function writeAndUndo(keepBundles: boolean) {
  const memory = new InMemoryMemoryStore();
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const notes = await memory.createBlock({
    label: "release notes", content: "", scope: "agent", agentIds: ["writer"]
  });
  const lease = createContextLease({ issuer: { id: "lead" },
    holder: { id: "writer", agentId: "writer" }, refs: [{ kind: "memory", id: notes.id }],
    permissions: ["write_back"], createdAt: at });
  const rollbackStore = new InMemoryOmegaDurableTaskMemoryRollbackBundleStore();
  const step = createOmegaDurableTaskMemoryWriteStep({
    stepId: "remember",
    memory,
    lease,
    record: { scope: "agent", agentId: "writer", content: "2.4.0 ships on Friday.", tags: [],
      importance: 0.8 },
    ...(keepBundles ? { rollbackStore } : {}) // (1)
  });
  await runOmegaDurableTaskEpoch({ taskId: "release", epochId: "mon", journal, at, steps: [step] });
  await memory.put({ scope: "agent", agentId: "writer", content: "Written later, by hand.",
    tags: [], importance: 0.5 }); // (2)
  const written = (await memory.list()).length;
  const undo = await compensateOmegaDurableTaskEpoch({ // (3)
    taskId: "release",
    epochId: "mon",
    journal,
    compensate: createOmegaDurableTaskMemoryWriteCompensator({ memory, rollbackStore })
  }).then((receipt) => `compensated ${receipt.compensated}`, (error: Error) => error.message);
  return { written, undo, left: (await memory.list()).length };
}

export async function main() {
  return { withStore: await writeAndUndo(true), withoutStore: await writeAndUndo(false) };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
