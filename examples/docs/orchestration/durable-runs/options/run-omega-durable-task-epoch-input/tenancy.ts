// RunOmegaDurableTaskEpochInput: `tenancy` names the tenant an epoch runs for. Two tenants that run the same task,
// epoch and step ids with one shared journal then each get a journal entry of their own: each charge runs once, and
// a tenant's re-run replays its own step, never the other tenant's.
import { InMemoryOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch } from "@omega/core";

export async function main() {
  const journal = new InMemoryOmegaDurableTaskJournalStore(); // shared by every tenant
  const charged: string[] = [];
  const nightly = (orgId: string) => runOmegaDurableTaskEpoch({
    taskId: "nightly-invoice",
    epochId: "2026-10-22",
    journal,
    tenancy: { orgId }, // (1)
    steps: [{ stepId: "charge", stepKind: "activity", handler: () => {
      charged.push(orgId);
      return { result: { chargedFor: orgId } };
    } }]
  });

  const acme = await nightly("acme");
  const globex = await nightly("globex"); // (2)
  const acmeAgain = await nightly("acme"); // (3)
  return {
    charged,
    keysDiffer: acme.steps[0]!.idempotencyKey !== globex.steps[0]!.idempotencyKey,
    globex: globex.steps[0]!.result,
    acmeAgain: { replayed: acmeAgain.steps[0]!.replayed, result: acmeAgain.steps[0]!.result }
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
