// Options example: OmegaDurableTaskMemoryRecordInput. The record a memory_write step writes: the
// fields of a memory record without its id and timestamps. The store's own rules still apply.
import {
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  createContextLease,
  createOmegaDurableTaskMemoryWriteStep,
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskMemoryRecordInput
} from "@omega/core";

const at = "2026-09-25T09:00:00.000Z";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const notes = await memory.createBlock({
    label: "release notes", content: "", scope: "agent", agentIds: ["writer"]
  });
  const lease = createContextLease({ issuer: { id: "lead" },
    holder: { id: "writer", agentId: "writer" }, refs: [{ kind: "memory", id: notes.id }],
    permissions: ["write_back"], createdAt: at });
  const step = (record: OmegaDurableTaskMemoryRecordInput) =>
    createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory, lease, record });
  const write = (epochId: string, record: OmegaDurableTaskMemoryRecordInput) =>
    runOmegaDurableTaskEpoch({ taskId: "release", epochId, journal, at, steps: [step(record)] })
      .then((receipt) => receipt.status, (error: Error) => error.message);

  const shared = await write("mon", {
    kind: "semantic", // (1)
    scope: "workspace",
    workspaceId: "ws-docs",
    orgId: "acme",
    ownerId: "user-7",
    sessionId: "standup-0925",
    content: "2.4.0 ships on Friday.",
    tags: ["release"],
    importance: 0.8,
    metadata: { topic: "release" } // (2)
  });
  const noOwner = await write("tue", { // (3)
    scope: "user", content: "Prefers short summaries.", tags: [], importance: 0.5
  });
  const [stored] = await memory.list();
  const steps = await journal.list({ taskId: "release" });
  return {
    shared,
    stored: {
      scope: stored?.scope, workspaceId: stored?.workspaceId, orgId: stored?.orgId,
      ownerId: stored?.ownerId, sessionId: stored?.sessionId, kind: stored?.kind,
      tags: stored?.tags, importance: stored?.importance,
      metadataKeys: Object.keys(stored?.metadata ?? {})
    },
    noOwner,
    journal: steps.map((step) => `${step.epochId} ${step.status}`) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
