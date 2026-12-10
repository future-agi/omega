// DeterministicConsolidationOptions: `contentKeyOf` decides which events are "the same", and
// `subjectKeyOf` which ones are about the same subject; `now` stamps the report.
import {
  createMemoryEventLog,
  createMemoryScopeRef,
  runConsolidationCycle,
  type MemoryEvent
} from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "agent:desk", scope: "agent", agentId: "desk" });
  const producer = { id: "desk", source: "learning" } as const;
  const texts = ["Refunds need a receipt.", "refunds need a receipt", "Invoices go out Monday."];
  for (const text of texts) {
    log.append({ kind: "observe", scope, producer, content: { text }, tags: ["billing"] });
  }
  const loose = (event: MemoryEvent) =>
    (event.content?.text ?? "").toLowerCase().replace(/\W/g, "");

  const exact = runConsolidationCycle(log, { scope }); // (1)
  const folded = runConsolidationCycle(log, { scope, contentKeyOf: loose }); // (2)
  const byTag = runConsolidationCycle(log, {
    scope,
    subjectKeyOf: (event) => event.tags?.[0], // (3)
    now: () => "2026-09-25T03:00:00.000Z" // (4)
  });
  return {
    exact: exact.consolidatedCandidates.length,
    folded: folded.consolidatedCandidates.map((c) => c.consolidatedFrom.length),
    byTag: { conflicts: byTag.contradictionClusters.length, startedAt: byTag.startedAt }
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
