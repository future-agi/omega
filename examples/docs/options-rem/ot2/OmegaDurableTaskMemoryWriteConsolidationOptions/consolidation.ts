// Options example: OmegaDurableTaskMemoryWriteConsolidationOptions. With consolidation set, a
// memory_write step plans the write, records an approved receipt, rehearses it and applies it.
import {
  InMemoryMemoryConsolidationReceiptStore,
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  createContextLease,
  createOmegaDurableTaskMemoryWriteStep,
  runOmegaDurableTaskEpoch,
  type JsonObject,
  type OmegaDurableTaskMemoryWriteConsolidationOptions
} from "@omega/core";

const at = "2026-09-25T09:00:00.000Z";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const receiptStore = new InMemoryMemoryConsolidationReceiptStore();
  const notes = await memory.createBlock({
    label: "release notes", content: "", scope: "agent", agentIds: ["writer"]
  });
  const lease = createContextLease({ id: "lease-notes", issuer: { id: "lead" },
    holder: { id: "writer", agentId: "writer" }, refs: [{ kind: "memory", id: notes.id }],
    permissions: ["write_back"], createdAt: at });
  const write = async (epochId: string,
    consolidation: OmegaDurableTaskMemoryWriteConsolidationOptions, actorAgentId?: string) => {
    const receipt = await runOmegaDurableTaskEpoch({ taskId: "release", epochId, journal, at,
      steps: [createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", memory, lease,
        ...(actorAgentId ? { actorAgentId } : {}), consolidation,
        record: { scope: "agent", agentId: "writer", content: `Noted on ${epochId}.`, tags: [],
          importance: 0.8 } })] });
    const result = receipt.steps[0]?.result as JsonObject;
    const steps = result["consolidation"] as Record<string, JsonObject> | undefined;
    return { status: receipt.status, recordId: result["memoryRecordId"],
      receipt: steps?.["receipt"], applied: steps?.["applyResult"]?.["status"] };
  };

  const reviewed = await write("mon", { // (1)
    receiptStore,
    reviewEvidenceRefs: ["review:standup"],
    metadata: { ticket: "OPS-7" }
  }, "writer");
  const held = await write("tue", { requireEvalEvidence: true }); // (2)
  const evaluated = await write("wed", {
    requireEvalEvidence: true,
    evalEvidenceRefs: ["eval:recall-suite/41"]
  });
  const strict = await write("thu", { // (3)
    requireRehearsalEvidence: true,
    requireActionRehearsal: true,
    rehearsalEvidenceRefs: ["dry-run:7"]
  });
  const off = await write("fri", { enabled: false, requireEvalEvidence: true }); // (4)
  return {
    reviewed: { status: reviewed.status, recordId: reviewed.recordId,
      reviewerId: reviewed.receipt?.["reviewerId"],
      reviewEvidenceRefs: reviewed.receipt?.["reviewEvidenceRefs"],
      ticket: (reviewed.receipt?.["metadata"] as JsonObject)["ticket"],
      saved: (await receiptStore.list()).length },
    held: `${held.status}: receipt ${held.receipt?.["status"]}, apply ${held.applied}`,
    evaluated: `${evaluated.status}: reviewer ${evaluated.receipt?.["reviewerId"]}`,
    strict: strict.status,
    off: { status: off.status, recordId: off.recordId, consolidated: off.receipt !== undefined },
    records: (await memory.list()).map((record) => record.content)
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
