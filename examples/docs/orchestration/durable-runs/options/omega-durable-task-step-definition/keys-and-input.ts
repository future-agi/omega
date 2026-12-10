// OmegaDurableTaskStepDefinition: the derived key covers task, epoch and step only, so a succeeded
// activity replays even when its `input` changed. Put what varies in the key: here the invoice
// number, so a corrected invoice is a new step record and is sent.
import { InMemoryOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@omega/core";

export async function main() {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const sent: string[] = [];
  const send = (invoice: string, keyed: boolean) => ({
    stepId: "send-invoice",
    stepKind: "activity" as const,
    input: { invoice }, // (1)
    ...(keyed ? { idempotencyKey: `send-invoice:${invoice}` } : {}), // (2)
    metadata: { channel: "email" },
    handler: () => {
      sent.push(invoice);
      return { result: { sent: invoice } };
    }
  });
  const run = (invoice: string, keyed: boolean, epochId: string) =>
    runOmegaDurableTaskEpoch({
      taskId: "billing",
      epochId,
      journal,
      steps: [send(invoice, keyed)]
    });

  const derived = [await run("INV-1", false, "sept"), await run("INV-1-corrected", false, "sept")];
  const keyed = [await run("INV-2", true, "oct"), await run("INV-2-corrected", true, "oct")];
  const noHandler = await runOmegaDurableTaskEpoch({
    taskId: "billing",
    epochId: "nov",
    journal,
    steps: [{ stepId: "send-invoice", stepKind: "activity" }] // (3)
  });
  return { derived, keyed, noHandler, sent };
}

if (process.argv[1] === import.meta.filename) await main();
