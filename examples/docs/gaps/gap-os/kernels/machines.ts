// The machine plane: a warm pool keeps blank machines ready, a tenant claims one and it is bound to
// that tenant for life, a crash leaves a machine the control plane wanted gone and one the backend
// leaked, and one reconciler pass cleans up both. Placement then picks a node for the next tenant.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MachineError,
  OMEGA_NODE_REGISTRY_PROTOCOL,
  bindMachineToTenant,
  createMachineJsonlStore,
  createMachineReconciler,
  createWarmMachinePool,
  selectNode,
  type MachineDriver,
  type MachineHandle,
  type ServingNodeRecord
} from "@omega/core";

type OwnedHandle = MachineHandle & { readonly nonce: string };

/** A driver for your backend. This one keeps its machines in a Map. */
export function createMapDriver(): MachineDriver & { running: Map<string, OwnedHandle> } {
  const running = new Map<string, OwnedHandle>();
  return {
    kind: "map",
    isolationClass: "process", // (1)
    running,
    async provision({ machineId, ownershipNonce: nonce }) {
      const handle = { machineId, providerRef: `vm-${machineId}`, running: true, nonce };
      running.set(machineId, handle);
      return handle;
    },
    async probe({ machineId }) {
      return { running: running.has(machineId), exists: running.has(machineId) };
    },
    async terminate({ machineId }) {
      running.delete(machineId);
    },
    async listOwned(nonce) {
      return [...running.values()].filter((handle) => handle.nonce === nonce);
    }
  };
}

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-machines-"));
  const driver = createMapDriver();
  const store = createMachineJsonlStore({ filePath: join(dir, "machines.jsonl") }); // (2)
  const spec = { templateId: "node22", region: "eu-west" };
  let next = 0;
  const pool = createWarmMachinePool({
    driver,
    store,
    policies: [{ ...spec, minWarm: 2, maxWarm: 3 }],
    ownershipNonce: "deploy-7", // (3)
    idFactory: () => `m${++next}`
  });
  try {
    console.log(`warmed: ${(await pool.ensureWarm()).created.join(", ")}`);
    const { record, warmHit } = await pool.claim("acme", spec);
    console.log(`acme got ${record.machineId}: warm hit ${warmHit}, ${record.state}`);
    try {
      bindMachineToTenant(record, "globex", Date.now()); // (4)
    } catch (error) {
      if (error instanceof MachineError) console.log(`rebind to globex: ${error.code}`);
    }
    await pool.release(record.machineId);
    console.log(`after release: ${store.get(record.machineId)?.state}`);

    const blank = store.list({ state: "ready" })[0]!;
    store.upsert({ ...blank, desiredState: "terminated" }); // (5)
    await driver.provision({ machineId: "leak", spec, ownershipNonce: "deploy-7" });
    const reconciler = createMachineReconciler({ store, pool, orphanedAfterMs: 0 });
    const report = await reconciler.reconcile(); // (6)
    const actions = report.actions.map((action) => `${action.machineId} ${action.outcome}`);
    console.log(`reconcile: ${actions.join(", ")}; reaped ${report.reaped.join(", ")}`);
    console.log(`backend runs: ${[...driver.running.keys()].join(", ") || "nothing"}`);

    const nowMs = Date.parse("2026-09-27T09:00:00Z");
    const node = (nodeId: string, region: string, cached: string[], load: number) =>
      ({
        protocol: OMEGA_NODE_REGISTRY_PROTOCOL,
        nodeId,
        region,
        capacity: 10,
        activeTenants: load,
        cachedTemplates: cached,
        endpoint: `http://${nodeId}:8787`,
        draining: false,
        registeredAtMs: nowMs,
        heartbeatAtMs: nowMs
      }) satisfies ServingNodeRecord;
    const nodes = [
      node("n1", "us-east", ["node22"], 1),
      node("n2", "eu-west", [], 0),
      node("n3", "eu-west", ["node22"], 7)
    ];
    const placement = selectNode(nodes, spec, { nowMs, staleAfterMs: 30_000 }); // (7)
    console.log(placement.explanation);
    return { record, report, placement };
  } finally {
    store.close?.();
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
