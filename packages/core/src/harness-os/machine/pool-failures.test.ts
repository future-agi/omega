import { describe, expect, it } from "vitest";

import { createWarmMachinePool, type MachineRecordStore } from "./pool.js";
import { MachineError, type MachineDriver, type MachineHandle, type MachineRecord } from "./types.js";

function memoryStore(): MachineRecordStore & { readonly all: Map<string, MachineRecord> } {
  const all = new Map<string, MachineRecord>();
  return {
    all,
    upsert: (record) => void all.set(record.machineId, record),
    get: (id) => all.get(id),
    list: (filter) =>
      [...all.values()].filter(
        (r) =>
          (filter?.templateId === undefined || r.templateId === filter.templateId) &&
          (filter?.region === undefined || r.region === filter.region) &&
          (filter?.state === undefined || r.state === filter.state) &&
          (filter?.tenantId === undefined || r.tenantId === filter.tenantId)
      )
  };
}

interface FakeDriver extends MachineDriver {
  readonly live: Map<string, MachineHandle>;
  failProvisionFor: Set<string>;
  failTerminate: boolean;
  failList: boolean;
  readonly terminated: string[];
}

function fakeDriver(withList = true): FakeDriver {
  const live = new Map<string, MachineHandle>();
  const driver: FakeDriver = {
    kind: "fake",
    isolationClass: "container",
    live,
    failProvisionFor: new Set(),
    failTerminate: false,
    failList: false,
    terminated: [],
    async provision(request) {
      if (driver.failProvisionFor.has(request.spec.templateId)) throw new Error(`backend down for ${request.spec.templateId}`);
      const handle: MachineHandle = { machineId: request.machineId, providerRef: `ref-${request.machineId}`, running: true, endpoint: `ep-${request.machineId}` };
      live.set(request.machineId, handle);
      return handle;
    },
    async probe(handle) {
      return { running: live.has(handle.machineId) };
    },
    async terminate(handle) {
      if (driver.failTerminate) throw new Error("backend refuses to terminate");
      live.delete(handle.machineId);
      driver.terminated.push(handle.machineId);
    },
    ...(withList
      ? {
          async listOwned() {
            if (driver.failList) throw new Error("list down");
            return [...live.values()];
          }
        }
      : {})
  };
  return driver;
}

function build(opts: { driver?: FakeDriver; policies?: Parameters<typeof createWarmMachinePool>[0]["policies"]; now?: { t: number } } = {}) {
  const driver = opts.driver ?? fakeDriver();
  const store = memoryStore();
  const now = opts.now ?? { t: 1_000 };
  let n = 0;
  const pool = createWarmMachinePool({
    driver,
    store,
    policies: opts.policies ?? [{ templateId: "tpl", region: "r1", minWarm: 2, maxWarm: 3 }],
    ownershipNonce: "nonce-1",
    clock: () => now.t,
    idFactory: () => `m${++n}`
  });
  return { driver, store, pool, now };
}

const SPEC = { templateId: "tpl", region: "r1" };

describe("warm pool construction refuses nonsense", () => {
  it("needs a driver and a store", () => {
    expect(() => createWarmMachinePool({ driver: null as never, store: memoryStore(), policies: [], ownershipNonce: "n" })).toThrow(MachineError);
    expect(() => createWarmMachinePool({ driver: fakeDriver(), store: null as never, policies: [], ownershipNonce: "n" })).toThrow(MachineError);
  });

  it.each([
    [{ templateId: "t", region: "r", minWarm: -1, maxWarm: 2 }, /minWarm/u],
    [{ templateId: "t", region: "r", minWarm: 1.5, maxWarm: 2 }, /minWarm/u],
    [{ templateId: "t", region: "r", minWarm: 3, maxWarm: 2 }, /maxWarm/u]
  ])("refuses policy %j", (policy, message) => {
    expect(() => createWarmMachinePool({ driver: fakeDriver(), store: memoryStore(), policies: [policy], ownershipNonce: "n" })).toThrow(message);
  });
});

describe("provision failure bookkeeping", () => {
  it("a failed provision leaves a failed record marked for termination, never a silent nothing", async () => {
    const { driver, store, pool } = build();
    driver.failProvisionFor.add("tpl");
    await expect(pool.claim("acme", SPEC)).rejects.toMatchObject({ code: "provision_failed" });
    const records = [...store.all.values()];
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ state: "failed", desiredState: "terminated" });
    expect(records[0]!.failure).toContain("backend down");
  });

  it("ensureWarm: one template being down does not stop the others from warming", async () => {
    const { driver, pool } = build({
      policies: [
        { templateId: "bad", region: "r1", minWarm: 2, maxWarm: 2 },
        { templateId: "good", region: "r1", minWarm: 2, maxWarm: 2 }
      ]
    });
    driver.failProvisionFor.add("bad");
    const result = await pool.ensureWarm();
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toContain("bad");
    expect(result.created).toHaveLength(2);
    expect(pool.stats().find((s) => s.templateId === "good")?.warm).toBe(2);
  });

  it("ensureWarm tops up only the shortfall", async () => {
    const { pool } = build();
    expect((await pool.ensureWarm()).created).toHaveLength(2);
    expect((await pool.ensureWarm()).created).toHaveLength(0);
  });
});

describe("claim and ceiling", () => {
  it("a warm blank is handed over as a hit; an empty pool cold-provisions; bound machines count to the ceiling", async () => {
    const { pool } = build({ policies: [{ templateId: "tpl", region: "r1", minWarm: 1, maxWarm: 2 }] });
    await pool.ensureWarm();
    const first = await pool.claim("a", SPEC);
    expect(first.warmHit).toBe(true);
    const second = await pool.claim("b", SPEC);
    expect(second.warmHit).toBe(false);
    expect(second.record.machineId).not.toBe(first.record.machineId);
    await expect(pool.claim("c", SPEC)).rejects.toMatchObject({ code: "pool_exhausted" });
  });

  it("release of an unknown machine is a typed error; release of a terminated one is a no-op", async () => {
    const { pool, driver } = build();
    await expect(pool.release("ghost")).rejects.toMatchObject({ code: "unknown_machine" });
    const claim = await pool.claim("a", SPEC);
    await pool.release(claim.record.machineId);
    await pool.release(claim.record.machineId);
    expect(driver.terminated).toEqual([claim.record.machineId]);
  });
});

describe("terminate failure bookkeeping", () => {
  it("a refused terminate keeps the machine marked for termination so the reaper retries it", async () => {
    const { pool, driver, store } = build();
    const claim = await pool.claim("a", SPEC);
    driver.failTerminate = true;
    await expect(pool.release(claim.record.machineId)).rejects.toMatchObject({ code: "terminate_failed" });
    expect(store.get(claim.record.machineId)).toMatchObject({ state: "failed", desiredState: "terminated" });
    expect(store.get(claim.record.machineId)!.failure).toContain("released: terminate failed");
    expect(driver.live.has(claim.record.machineId)).toBe(true);

    driver.failTerminate = false;
    const reaped = await pool.reap();
    expect(reaped.terminated).toContain(claim.record.machineId);
    expect(store.get(claim.record.machineId)!.state).toBe("terminated");
    expect(driver.live.has(claim.record.machineId)).toBe(false);
  });

  it("reap swallows a terminate failure and tries the machine again on the next pass", async () => {
    const { pool, driver, store } = build();
    const claim = await pool.claim("a", SPEC);
    driver.failTerminate = true;
    await pool.release(claim.record.machineId).catch(() => undefined);
    expect((await pool.reap()).terminated).toEqual([]);
    expect(store.get(claim.record.machineId)!.state).toBe("failed");
    driver.failTerminate = false;
    expect((await pool.reap()).terminated).toEqual([claim.record.machineId]);
  });

  it("a record with no providerRef is terminated in the books without calling the backend", async () => {
    const { pool, driver, store, now } = build();
    store.upsert({
      protocol: "omega-machine/v1", machineId: "orphan", templateId: "tpl", region: "r1", state: "requested", desiredState: "ready",
      createdAtMs: now.t, updatedAtMs: now.t
    } as MachineRecord);
    now.t += 10_000;
    const reaped = await pool.reap();
    expect(reaped.terminated).toContain("orphan");
    expect(store.get("orphan")!.state).toBe("terminated");
    expect(driver.terminated).not.toContain("orphan");
  });
});

describe("reap: who counts as an orphan", () => {
  it("orphanedAfterMs protects a fresh in-flight record and takes an old one", async () => {
    const { pool, store, now } = build();
    const mk = (id: string, updatedAtMs: number) =>
      store.upsert({ machineId: id, templateId: "tpl", region: "r1", state: "provisioning", desiredState: "ready", createdAtMs: updatedAtMs, updatedAtMs } as MachineRecord);
    mk("fresh", now.t);
    mk("old", now.t - 60_000);
    const reaped = await pool.reap({ orphanedAfterMs: 30_000 });
    expect(reaped.terminated).toEqual(["old"]);
    expect(store.get("fresh")!.state).toBe("provisioning");
  });

  it("a blank older than maxIdleMs is reaped; a younger one and a bound one are kept", async () => {
    const { pool, store, now, driver } = build({
      policies: [{ templateId: "tpl", region: "r1", minWarm: 2, maxWarm: 3, maxIdleMs: 5_000 }]
    });
    await pool.ensureWarm();
    const bound = await pool.claim("a", SPEC);
    now.t += 4_000;
    expect((await pool.reap()).terminated).toEqual([]);
    now.t += 2_000;
    const reaped = await pool.reap();
    expect(reaped.terminated).toHaveLength(1);
    expect(reaped.terminated).not.toContain(bound.record.machineId);
    expect(store.get(bound.record.machineId)!.state).toBe("bound");
    expect(driver.live.has(bound.record.machineId)).toBe(true);
  });

  it("an explicit olderThanMs overrides the policy", async () => {
    const { pool, now } = build();
    await pool.ensureWarm();
    now.t += 1_000;
    expect((await pool.reap({ olderThanMs: 10_000 })).terminated).toEqual([]);
    expect((await pool.reap({ olderThanMs: 500 })).terminated).toHaveLength(2);
  });

  it("terminates a backend machine carrying our nonce that no record claims; a driver that cannot list is not guessed at", async () => {
    const { pool, driver } = build();
    driver.live.set("leak", { machineId: "leak", providerRef: "ref-leak", running: true });
    expect((await pool.reap()).terminated).toEqual(["leak"]);
    expect(driver.live.has("leak")).toBe(false);

    const blind = build({ driver: fakeDriver(false) });
    blind.driver.live.set("leak", { machineId: "leak", providerRef: "ref-leak", running: true });
    expect((await blind.pool.reap()).terminated).toEqual([]);
    expect(blind.driver.live.has("leak")).toBe(true);
  });

  it("a failing listOwned does not break the reap; a failing leak terminate is retried next pass", async () => {
    const { pool, driver } = build();
    driver.live.set("leak", { machineId: "leak", providerRef: "ref-leak", running: true });
    driver.failList = true;
    expect((await pool.reap()).terminated).toEqual([]);
    driver.failList = false;
    driver.failTerminate = true;
    expect((await pool.reap()).terminated).toEqual([]);
    driver.failTerminate = false;
    expect((await pool.reap()).terminated).toEqual(["leak"]);
  });
});

describe("stats", () => {
  it("counts warm, bound and total per template", async () => {
    const { pool } = build();
    await pool.ensureWarm();
    await pool.claim("a", SPEC);
    const [row] = pool.stats();
    expect(row).toMatchObject({ templateId: "tpl", region: "r1", warm: 1, bound: 1 });
  });
});
