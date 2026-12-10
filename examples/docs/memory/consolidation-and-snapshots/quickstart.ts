// A consolidation cycle over one scope of the event log: repeats become one summary, and two
// events that disagree about the same subject are reported instead of merged.
import { createMemoryEventLog, createMemoryScopeRef, runConsolidationCycle } from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "agent:support", scope: "agent", agentId: "support" });
  const producer = { id: "support-bot", source: "learning" } as const;
  const observe = (text: string, subject?: string) => {
    const content = subject ? { text, data: { subject } } : { text };
    return log.append({ kind: "observe", scope, producer, content });
  };

  for (let i = 0; i < 3; i += 1) observe("Refunds over 500 EUR need a manager's approval."); // (1)
  observe("The help desk opens at 9am.", "help-desk-hours"); // (2)
  observe("The help desk opens at 8am.", "help-desk-hours");

  const report = runConsolidationCycle(log, { scope }); // (3)
  const [summary] = report.consolidatedCandidates;
  console.log(`scanned ${report.scanned}, summaries ${report.consolidatedCandidates.length}`);
  const tier = log.effectiveTier(summary!.eventId);
  console.log(`summary of ${summary?.consolidatedFrom.length} events, tier ${tier}`);
  const [conflict] = report.contradictionClusters;
  const events = conflict?.eventIds.length;
  console.log(`contested: ${conflict?.subjectKey} (${conflict?.relation}, ${events} events)`);

  const again = runConsolidationCycle(log, { scope }); // (4)
  console.log(`second cycle summaries: ${again.consolidatedCandidates.length}`);
  return { report, again };
}

if (process.argv[1] === import.meta.filename) await main();
