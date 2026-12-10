// RunOmegaDurableTaskEpochInput: `at` pins one timestamp for the whole epoch (every journal save,
// the handler context and the receipt), which makes tests reproducible; `metadata` is recorded on
// the receipt. Without `at`, each save takes the clock at that moment.
import { InMemoryOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@omega/core";

export async function main() {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const seen: string[] = [];
  const receipt = await runOmegaDurableTaskEpoch({
    taskId: "report",
    epochId: "2026-09-25",
    journal,
    at: "2026-09-25T02:00:00.000Z", // (1)
    metadata: { trigger: "cron" },
    steps: [
      { stepId: "query", stepKind: "compute", handler: ({ at }) => {
        seen.push(at);
        return { result: 3 };
      } },
      { stepId: "render", stepKind: "compute", handler: ({ at, sequence }) => {
        seen.push(at);
        return { result: `step ${sequence}` };
      } }
    ]
  });
  return { receipt, seen, records: await journal.list() };
}

if (process.argv[1] === import.meta.filename) await main();
