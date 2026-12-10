// Options example: CreateOmegaDurableTaskMemoryWriteStepInput. The step builder takes the write
// spec plus the step's identity: stepId, idempotencyKey and input.
import {
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  createContextLease,
  createOmegaDurableTaskMemoryWriteStep,
  runOmegaDurableTaskEpoch,
  type CreateOmegaDurableTaskMemoryWriteStepInput
} from "@omega/core";

const at = "2026-09-25T09:00:00.000Z";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const notes = await memory.createBlock({
    label: "release notes", content: "", scope: "agent", agentIds: ["writer"]
  });
  const write: CreateOmegaDurableTaskMemoryWriteStepInput = {
    stepId: "remember", // (1)
    memory,
    lease: createContextLease({ id: "lease-notes", issuer: { id: "lead" },
      holder: { id: "writer", agentId: "writer" }, refs: [{ kind: "memory", id: notes.id }],
      permissions: ["write_back"], createdAt: at }),
    record: { scope: "agent", agentId: "writer", content: "2.4.0 ships on Friday.", tags: [],
      importance: 0.8 }
  };
  const run = (epochId: string, step: Partial<CreateOmegaDurableTaskMemoryWriteStepInput> = {}) =>
    runOmegaDurableTaskEpoch({ taskId: "release", epochId, journal, at,
      steps: [createOmegaDurableTaskMemoryWriteStep({ ...write, ...step })] });
  const once = {
    idempotencyKey: "release-note:2.4.0", // (2)
    input: { note: "the 2.4.0 release date" } // (3)
  };

  const epochs = [
    await run("mon"), await run("tue"), await run("wed", once), await run("thu", once)
  ];
  const blankStepId = (() => {
    try {
      createOmegaDurableTaskMemoryWriteStep({ ...write, stepId: " " }); // (4)
      return "built";
    } catch (error) {
      return (error as Error).message;
    }
  })();
  const monKey = epochs[0]?.steps[0]?.idempotencyKey ?? "";
  return {
    steps: epochs.map(({ epochId, steps: [step] }) =>
      `${epochId}: ${step?.idempotencyKey}, replayed ${step?.replayed}`),
    records: (await memory.list()).length,
    defaultInput: Object.keys((await journal.get(monKey))?.input ?? {}),
    pinnedInput: (await journal.get("release-note:2.4.0"))?.input,
    blankStepId
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
