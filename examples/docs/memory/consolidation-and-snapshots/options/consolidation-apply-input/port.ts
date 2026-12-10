// ConsolidationApplyInput: `applyConsolidation` applies a ready plan through a small store port.
// It is a dry run unless `apply` is true, and an apply returns the bundle that undoes it.
import {
  applyConsolidation,
  createMemoryConsolidationPlanFromBundle,
  rollbackConsolidation,
  type ConsolidationApplyPort,
  type MemoryConnector
} from "@omega/memory";
import { duplicateStore } from "../../store-fixture.ts";

const portFor = (memory: MemoryConnector): ConsolidationApplyPort => ({
  takePriorBundle: (label) => memory.exportSnapshot({ label }),
  restoreFromBundle: async (bundle) => void (await memory.restoreSnapshot(bundle)),
  putRecord: (record) => memory.put(record),
  deleteRecord: (id) => memory.delete(id),
  listRecords: (scope) => memory.list(scope)
});

export async function main() {
  const { store, bundle } = await duplicateStore();
  const plan = createMemoryConsolidationPlanFromBundle(bundle);
  const port = portFor(store); // (1)
  const count = async () => (await store.list()).length;

  const notReady = await applyConsolidation({ plan, store: port, apply: true }); // (2)
  const ready = { ...plan, status: "ready" as const }; // stands in for an approved plan
  const dryRun = await applyConsolidation({ plan: ready, store: port }); // (3)
  const afterDryRun = await count();
  const applied = await applyConsolidation({
    plan: ready,
    store: port,
    apply: true,
    now: "2026-09-25T02:00:00.000Z", // (4)
    idFactory: (prefix) => `${prefix}_0001`,
    actorId: "rest-cycle"
  });
  const afterApply = await count();
  await rollbackConsolidation(applied, port); // (5)
  return {
    notReady: notReady.outcome,
    dryRun: `${dryRun.outcome}, records ${afterDryRun}`,
    applied: `${applied.outcome} ${applied.id}, pruned ${applied.prunedRecordIds.length}`,
    records: { afterApply, afterRollback: await count() }
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
