// signals, strengthenRecallThreshold, maxImportanceDelta, trivialImportanceThreshold, staleAgeMs,
// now and idFactory: which records get an importance change, by how much, and proposal names.
import { InMemoryMemoryStore, reconcileMemory, type ReconciliationSignal } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const ops = { scope: "workspace" as const, workspaceId: "ops", tags: [] };
  const runbook = await store.put({ ...ops, content: "Drain workers first.", importance: 0.5 });
  await store.put({ ...ops, content: "The kettle is on floor 3.", importance: 0.15 });
  const records = await store.list();
  const signals = new Map<string, ReconciliationSignal>([
    [runbook.id, { recordId: runbook.id, recallCount: 2 }] // (1)
  ]);
  const day = 24 * 3600 * 1000;
  const inTwoMonths = new Date(Date.now() + 60 * day).toISOString();

  const changes = (options = {}) =>
    reconcileMemory(records, { signals, ...options }).reweightingProposals.map((proposal) => {
      const name = proposal.recordId === runbook.id ? "runbook" : "trivia";
      return `${name} ${proposal.delta} ${proposal.reason}`;
    });
  const named = reconcileMemory(records, { idFactory: (prefix, index) => `${prefix}-${index}` });
  return {
    byDefault: changes(), // (2)
    recalledTwiceCounts: changes({ strengthenRecallThreshold: 2 }),
    smallerSteps: changes({ strengthenRecallThreshold: 2, maxImportanceDelta: 0.05 }),
    nothingTrivial: changes({ trivialImportanceThreshold: 0.1 }),
    twoMonthsLater: changes({ now: inTwoMonths }), // (3)
    longerMemory: changes({ now: inTwoMonths, staleAgeMs: 90 * day }),
    namedProposals: named.allProposals.map((proposal) => proposal.proposalId) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
