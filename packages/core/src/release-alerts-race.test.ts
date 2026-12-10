import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  FileAgentReleaseScorecardAlertDispatchStore,
  FileAgentReleaseDeploymentDriftAlertDispatchStore,
  FileAppProofBundleDriftAlertDispatchStore,
  FileA2AAgentCardTrustProviderRotationAlertDispatchStore,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan,
  dispatchAppProofBundleDriftAlertDeliveryPlan,
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan
} from "./release-alerts.js";

interface DispatchStore<Result> {
  recordDispatch(result: Result): Promise<Result>;
  getDispatch(id: string): Promise<Result | undefined>;
  listDispatches(): Promise<Result[]>;
}

const dispatchedAt = "2026-10-31T00:00:00.000Z";

// The public dispatchers construct valid results without a store or any sink I/O.
function emptyPlan(index: number) {
  return {
    id: `race_plan_${index}`,
    generatedAt: dispatchedAt,
    fingerprint: `race_fingerprint_${index}`,
    historyId: "race_history",
    cadence: "hourly" as const,
    sinks: [],
    deliveries: [],
    suppressions: [],
    summary: { deliveries: 0 }
  };
}

function checkStore<Result extends { readonly id: string }>(
  name: string,
  open: (filePath: string) => DispatchStore<Result>,
  fixture: (index: number) => Promise<Result>
): void {
  describe(name, () => {
    it("preserves acknowledged dispatches when warmed instances alternate writes", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-release-alerts-stale-"));
      try {
        const file = path.join(dir, "nested", "dispatches.json");
        const first = open(file);
        const second = open(file);
        expect(await first.listDispatches()).toEqual([]);
        expect(await second.listDispatches()).toEqual([]);
        const a = await fixture(0);
        const b = await fixture(1);
        await first.recordDispatch(a);
        await second.recordDispatch(b);

        // RC1 fails here: the second writer cached an empty map before a was saved.
        await expect(open(file).listDispatches()).resolves.toEqual(expect.arrayContaining([a, b]));
        await expect(first.getDispatch(b.id)).resolves.toEqual(b);
        await expect(second.getDispatch(a.id)).resolves.toEqual(a);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 30_000);

    it.each([1, 2])("preserves 30 concurrent dispatches with %i writer instance(s) and four readers", async (instanceCount) => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-release-alerts-race-"));
      try {
        const file = path.join(dir, "dispatches.json");
        const stores = Array.from({ length: instanceCount }, () => open(file));
        await Promise.all(stores.map((store) => store.listDispatches()));
        const records = await Promise.all(Array.from({ length: 30 }, (_, index) => fixture(index)));
        const acknowledged: string[] = [];
        const errors: string[] = [];
        const readerErrors: string[] = [];
        let done = false;
        const readers = Array.from({ length: 4 }, (_, index) => (async () => {
          try {
            do {
              await Promise.all([
                stores[index % instanceCount]!.getDispatch(records[index]!.id),
                stores[index % instanceCount]!.listDispatches()
              ]);
              await yieldTurn();
            } while (!done);
          } catch (error) {
            readerErrors.push(String(error));
          }
        })());
        try {
          // With two instances, each receives 15 distinct records. Settle all I/O
          // before asserting, so a temp-file collision fails an assertion, not cleanup.
          await Promise.all(records.map((record, index) =>
            stores[index % instanceCount]!.recordDispatch(record).then(
              (saved) => { acknowledged.push(saved.id); },
              (error) => { errors.push(String(error)); }
            )
          ));
        } finally {
          done = true;
          await Promise.all(readers);
        }

        const fresh = open(file);
        await expect(fresh.listDispatches()).resolves.toEqual(expect.arrayContaining(
          acknowledged.map((id) => expect.objectContaining({ id }))
        ));
        expect(errors).toEqual([]);
        expect(readerErrors).toEqual([]);
        expect(acknowledged).toHaveLength(30);
        await expect(fresh.listDispatches()).resolves.toHaveLength(30);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 30_000);
  });
}

checkStore(
  "FileAgentReleaseScorecardAlertDispatchStore",
  (file) => new FileAgentReleaseScorecardAlertDispatchStore(file),
  (index) => dispatchAgentReleaseScorecardAlertDeliveryPlan(emptyPlan(index), { dispatchedAt, dryRun: true })
);
checkStore(
  "FileAgentReleaseDeploymentDriftAlertDispatchStore",
  (file) => new FileAgentReleaseDeploymentDriftAlertDispatchStore(file),
  (index) => dispatchAgentReleaseDeploymentDriftAlertDeliveryPlan(emptyPlan(index), { dispatchedAt, dryRun: true })
);
checkStore(
  "FileAppProofBundleDriftAlertDispatchStore",
  (file) => new FileAppProofBundleDriftAlertDispatchStore(file),
  (index) => dispatchAppProofBundleDriftAlertDeliveryPlan(emptyPlan(index), { dispatchedAt, dryRun: true })
);
checkStore(
  "FileA2AAgentCardTrustProviderRotationAlertDispatchStore",
  (file) => new FileA2AAgentCardTrustProviderRotationAlertDispatchStore(file),
  (index) => dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(emptyPlan(index), { dispatchedAt, dryRun: true })
);
