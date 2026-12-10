// OmegaDurableTaskJournalFilter: list(filter) returns the records that match every field given,
// oldest first. `limit` keeps the newest N of them.
import { InMemoryOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@omega/core";

export async function main() {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  for (const [epochId, fail] of [["night-1", false], ["night-2", true]] as const) {
    await runOmegaDurableTaskEpoch({
      taskId: "digest",
      epochId,
      journal,
      steps: [
        { stepId: "collect", stepKind: "activity", handler: () => ({ result: 12 }) },
        { stepId: "send", stepKind: "activity", handler: () => {
          if (fail) throw new Error("mail server down");
          return { result: "sent" };
        } }
      ]
    });
  }

  const ids = (records: { epochId: string; stepId: string }[]) =>
    records.map((r) => `${r.epochId}/${r.stepId}`);
  return {
    all: ids(await journal.list()),
    oneEpoch: ids(await journal.list({ taskId: "digest", epochId: "night-2" })), // (1)
    failed: ids(await journal.list({ status: "failed" })), // (2)
    sends: ids(await journal.list({ stepId: "send", stepKind: "activity" })),
    newest: ids(await journal.list({ limit: 1 })), // (3)
    none: ids(await journal.list({ limit: 0 }))
  };
}

if (process.argv[1] === import.meta.filename) await main();
