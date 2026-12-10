import { describe, expect, it } from "vitest";

import { createWarmMachinePool, type MachineRecordStore } from "./pool.js";
import { MachineError, type MachineDriver, type MachineHandle, type MachineRecord } from "./types.js";

function memoryStore(): MachineRecordStore {
  const all = new Map<string, MachineRecord>();
  return {
    upsert: (record) => void all.set(record.machineId, record),
    get: (id) => all.get(id),
    list: (filter) => [...all.values()].filter((r) => (filter?.templateId === undefined || r.templateId === filter.templateId) && (filter?.region === undefined || r.region === filter.region) && (filter?.state === undefined || r.state === filter.state) && (filter?.tenantId === undefined || r.tenantId === filter.tenantId))
  };
}

describe("a pool asked to provision a machine id it already holds", () => {
  it("refuses with a typed error, keeps the first machine's record, and does not call the driver again", async () => {
    const provisioned: string[] = [];
    const driver: MachineDriver = {
      kind: "fake",
      isolationClass: "container",
      async provision(request) {
        provisioned.push(request.machineId);
        return { machineId: request.machineId, providerRef: `ref-${provisioned.length}`, running: true } satisfies MachineHandle;
      },
      async probe() { return { running: true }; },
      async terminate() { /* gone */ }
    };
    const store = memoryStore();
    const pool = createWarmMachinePool({ driver, store, ownershipNonce: "n-1", idFactory: () => "same-id", policies: [{ templateId: "t", region: "r", minWarm: 0, maxWarm: 2 }] });
    const first = await pool.claim("a", { templateId: "t", region: "r" });
    const second = await pool.claim("b", { templateId: "t", region: "r" }).then(() => undefined, (cause: unknown) => cause);
    expect(second).toBeInstanceOf(MachineError);
    expect((second as MachineError).code).toBe("invalid_id");
    expect((second as MachineError).machineId).toBe("same-id");
    expect(provisioned).toEqual(["same-id"]);
    expect(store.get("same-id")?.providerRef).toBe(first.record.providerRef);
    expect(store.get("same-id")?.tenantId).toBe(first.record.tenantId);
  });
});
