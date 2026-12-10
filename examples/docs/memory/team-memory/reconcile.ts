// A reconciliation pass over a team's records: it proposes a summary for a cluster of related
// notes, a winner for a flagged contradiction, and importance changes. It writes nothing.
import { InMemoryMemoryStore, reconcileMemory, type ReconciliationSignal } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const ops = { scope: "workspace", workspaceId: "ops", kind: "episodic" } as const;
  const note = (content: string, tags: string[], importance: number) =>
    store.put({ ...ops, content, tags, importance });
  await note("Queue backlog paged on-call at 02:10.", ["incident", "queue"], 0.5);
  await note("Queue backlog cleared after a worker restart.", ["incident", "queue"], 0.6);
  const old = await note("Deploy window is Tuesday.", ["deploys"], 0.4);
  const current = await note("Deploy window is Thursday.", ["deploys"], 0.7);
  const runbook = await note("Drain workers before a restart.", ["runbook"], 0.5);

  const signals = new Map<string, ReconciliationSignal>([
    [old.id, { recordId: old.id, contradictsPeerId: current.id }], // (1)
    [runbook.id, { recordId: runbook.id, recallCount: 4 }] // (2)
  ]);
  const result = reconcileMemory(await store.list(), { signals }); // (3)

  const content = new Map((await store.list()).map((record) => [record.id, record.content]));
  const summaries = result.abstractionProposals.map((proposal) => proposal.semanticSummary.content);
  for (const summary of summaries.sort()) console.log(`summary: ${summary}`);
  for (const pair of result.contradictionResolutionProposals) {
    const [keep, flag] = [content.get(pair.keepId), content.get(pair.flagId)];
    console.log(`keep "${keep}", flag "${flag}" (${pair.resolution})`);
  }
  for (const change of result.reweightingProposals) {
    const { currentImportance, proposedImportance, reason } = change;
    console.log(`importance ${currentImportance} -> ${proposedImportance} (${reason})`);
  }
  console.log(`applied: ${result.applied}; records in the store: ${(await store.list()).length}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
