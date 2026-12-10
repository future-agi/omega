// MachineReconcilerOptions and the warm-pool policy's maxIdleMs, on an injected clock: a provision
// still in flight is left alone until it is older than orphanedAfterMs, and a blank that waited
// past maxIdleMs is retired. A tick that starts while another pass runs does nothing.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OMEGA_MACHINE_PROTOCOL,
  createMachineJsonlStore,
  createMachineReconciler,
  createWarmMachinePool,
  type MachineReconcileReport
} from "@omega/core";
import { createMapDriver } from "../kernels/machines.ts";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-reconcile-"));
  let clock = Date.parse("2026-09-27T09:00:00Z");
  const spec = { templateId: "py312", region: "us-east" };
  const driver = createMapDriver();
  const store = createMachineJsonlStore({ filePath: join(dir, "machines.jsonl") });
  let next = 0;
  const pool = createWarmMachinePool({
    driver,
    store,
    policies: [{ ...spec, minWarm: 1, maxWarm: 1, maxIdleMs: 3_600_000 }], // (1)
    ownershipNonce: "deploy-9",
    clock: () => clock,
    idFactory: () => `w${++next}`
  });
  try {
    await pool.ensureWarm();
    store.upsert({ // (2)
      protocol: OMEGA_MACHINE_PROTOCOL,
      machineId: "inflight",
      driverKind: "map",
      isolationClass: "process",
      ...spec,
      state: "provisioning",
      desiredState: "ready",
      createdAtMs: clock,
      updatedAtMs: clock,
      ownershipNonce: "deploy-9"
    });
    const reconciler = createMachineReconciler({
      store,
      pool,
      clock: () => clock,
      orphanedAfterMs: 300_000
    });
    const soon = await reconciler.reconcile();
    clock += 2 * 3_600_000; // (3)
    const tick = (): Promise<MachineReconcileReport> => reconciler.reconcile();
    const passes = [tick(), tick()];
    const [later, overlapping] = await Promise.all(passes); // (4)
    return {
      soon: soon.reaped,
      later: [...(later?.reaped ?? [])].sort(),
      overlapping: overlapping?.skippedOverlap,
      states: store.list().map((record) => `${record.machineId}=${record.state}`)
    };
  } finally {
    store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
