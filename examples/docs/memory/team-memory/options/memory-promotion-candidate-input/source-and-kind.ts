// sourceRecordIds, proposedScope, proposedKind, proposedTags and evidence: what a proposal carries to
// the reviewer, and what an approved one becomes in the store.
import {
  InMemoryMemoryStore,
  MemoryPromotionTenancyError,
  createMemoryPromotionQueue,
  writeInstitutionalMemory
} from "@omega/memory";

export async function main() {
  const queue = createMemoryPromotionQueue();
  const store = new InMemoryMemoryStore();
  const content = "Page the database on-call before a failover.";

  const candidate = queue.propose({
    content,
    proposedBy: { kind: "agent", id: "ops-bot" },
    sourceRecordIds: ["mem_17", "mem_22"], // (1)
    proposedScope: "workspace", // (2)
    proposedKind: "procedural", // (3)
    proposedTags: ["runbook"], // (4)
    evidence: { incidents: 3 } // (5)
  });
  const merged = queue.propose({
    content,
    proposedBy: { kind: "agent", id: "audit-bot" },
    sourceRecordIds: ["mem_22", "mem_31"],
    proposedKind: "semantic" // (6)
  });

  const reviewer = { kind: "human", id: "dana@acme" } as const;
  const decision = queue.decide({ candidateId: candidate.id, verdict: "approve", reviewer, authenticatedCaller: { id: reviewer.id } });
  let wrongTenant = "written";
  try {
    await writeInstitutionalMemory(store, decision, { tenancy: { orgId: "acme" } }); // (7)
  } catch (error) {
    if (!(error instanceof MemoryPromotionTenancyError)) throw error;
    wrongTenant = error.code;
  }
  const tenancy = { workspaceId: "ops" };
  const record = await writeInstitutionalMemory(store, decision, { tenancy });
  const { institutional } = record.metadata as { institutional: { sourceRecordIds: string[] } };

  const lee = { kind: "human", id: "lee" } as const;
  const plain = queue.propose({ content: "Rotate the backup keys.", proposedBy: lee });
  return {
    merged: {
      sameCandidate: merged.id === candidate.id,
      occurrences: merged.occurrences,
      sourceRecordIds: merged.sourceRecordIds,
      proposedKind: merged.proposedKind
    },
    candidate: {
      proposedScope: candidate.proposedScope,
      proposedTags: candidate.proposedTags,
      evidence: candidate.evidence
    },
    wrongTenant,
    record: {
      scope: record.scope,
      workspaceId: record.workspaceId,
      kind: record.kind,
      tags: record.tags,
      sourceRecordIds: institutional.sourceRecordIds
    },
    defaults: {
      proposedScope: plain.proposedScope,
      proposedKind: plain.proposedKind ?? null,
      proposedTags: plain.proposedTags,
      sourceRecordIds: plain.sourceRecordIds
    }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
