// Fix for "journal transition conflict … cannot replace succeeded with succeeded": a compute step is
// re-run on every drive of an epoch, so it must return the same result from the same prior results.
import {
  InMemoryOmegaDurableTaskJournalStore,
  runOmegaDurableTaskEpoch,
  type OmegaDurableTaskStepDefinition
} from "@omega/core";

export async function main() {
  const steps: OmegaDurableTaskStepDefinition[] = [
    {
      stepId: "fetch",
      stepKind: "activity",
      input: { report: 7 },
      handler: () => ({ result: { rows: 42, fetchedAt: new Date().toISOString() } }) // (1)
    },
    {
      stepId: "summary",
      stepKind: "compute",
      handler: ({ priorResults }) => {
        const { rows, fetchedAt } = priorResults.fetch as { rows: number; fetchedAt: string };
        return { result: `${rows} rows as of ${fetchedAt}` }; // (2)
      }
    }
  ];
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const task = { taskId: "report-7", epochId: "attempt-1", steps, journal };
  const first = await runOmegaDurableTaskEpoch(task);
  const again = await runOmegaDurableTaskEpoch(task);
  return { first, again };
}
