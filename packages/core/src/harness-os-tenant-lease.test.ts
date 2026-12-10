/**
 * Tests for the TENANT LEASE plane - the ownership mechanism that lets more than one server run.
 *
 * These are not unit tests of a data structure. Each one EXECUTES two independent store handles over
 * ONE real file-backed SQLite database, which is two genuine writers against one control plane - the
 * exact situation the single-writer lockfile forbade. The proof obligations of the multi-node
 * design:
 *
 *   P1  A holds; A's lease expires; B steals; A's NEXT WRITE IS REFUSED AT THE STORE.
 *       This is the whole design. A lease that merely "returns false on acquire" proves nothing:
 *       the failure mode is a stalled owner that never asked again and just wrote.
 *   P2  Tokens are monotonic and never reused - including across a store restart, where a naive
 *       implementation that deleted released rows would re-mint token 1 and un-fence a stale writer.
 *
 * The clock is injected everywhere, so expiry is driven exactly rather than slept through.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createTenantLeaseManager,
  createTenantLeaseSqliteStore,
  runTenantLeaseConformance,
  summarizeTenantLeaseConformance,
  TenantLeaseError,
  type TenantLeaseLossReason,
  type TenantLeaseStore
} from "./harness-os-tenant-lease.js";

const TTL_MS = 30_000;

describe("tenant lease: two servers over one control plane", () => {
  let dir: string;
  let databasePath: string;
  let storeA: TenantLeaseStore;
  let storeB: TenantLeaseStore;
  let clockA = 1_000_000;
  let clockB = 1_000_000;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "omega-tenant-lease-"));
    databasePath = path.join(dir, "control-plane.sqlite");
    // TWO handles over ONE file: two servers, not two objects in one process's imagination.
    storeA = createTenantLeaseSqliteStore({ databasePath });
    storeB = createTenantLeaseSqliteStore({ databasePath });
    clockA = 1_000_000;
    clockB = 1_000_000;
  });

  afterEach(() => {
    storeA.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function managerA(onFenced?: (tenantId: string, reason: TenantLeaseLossReason) => void) {
    return createTenantLeaseManager({
      store: storeA,
      ownerId: "server-a",
      ttlMs: TTL_MS,
      renewIntervalMs: 5_000,
      clock: () => clockA,
      ...(onFenced !== undefined ? { onFenced } : {})
    });
  }

  function managerB() {
    return createTenantLeaseManager({
      store: storeB,
      ownerId: "server-b",
      ttlMs: TTL_MS,
      renewIntervalMs: 5_000,
      clock: () => clockB
    });
  }

  it("a real file-backed store declares itself multi-writer; an in-memory one does not", () => {
    expect(storeA.supportsMultiWriter).toBe(true);
    const fixture = createTenantLeaseSqliteStore({ databasePath: ":memory:" });
    try {
      expect(fixture.supportsMultiWriter).toBe(false);
    } finally {
      fixture.close();
    }
  });

  it("refuses a second live owner while the first lease is unexpired", () => {
    const a = managerA();
    const b = managerB();
    const held = a.acquire("acme");
    expect(held.token).toBeGreaterThan(0);

    expect(b.tryAcquire("acme")).toBeUndefined();
    expect(() => b.acquire("acme")).toThrowError(TenantLeaseError);
    try {
      b.acquire("acme");
    } catch (error) {
      expect((error as TenantLeaseError).code).toBe("lease_held");
      expect((error as TenantLeaseError).currentOwnerId).toBe("server-a");
    }
    expect(a.isHeld("acme")).toBe(true);
    expect(b.isHeld("acme")).toBe(false);
  });

  it("P1: after expiry B steals, and A's next write is REFUSED AT THE STORE", () => {
    const lost: { tenantId: string; reason: TenantLeaseLossReason }[] = [];
    const a = managerA((tenantId, reason) => lost.push({ tenantId, reason }));
    const b = managerB();

    const aLease = a.acquire("acme");
    a.write("acme", { step: "a-owns-this" });

    // A stalls: GC pause, SIGSTOP, a partition. Its own clock does not advance. B's does.
    clockB = clockA + TTL_MS + 1;
    const bLease = b.acquire("acme");
    expect(bLease.token).toBeGreaterThan(aLease.token);

    // A wakes up still believing it owns the tenant - `a.isHeld` is deliberately still true here,
    // because A has had no round trip that could tell it otherwise. This is the real failure mode.
    expect(a.isHeld("acme")).toBe(true);

    // ...and the store refuses it anyway. THIS is the safety property.
    let refusal: TenantLeaseError | undefined;
    try {
      a.write("acme", { step: "a-should-never-land" });
    } catch (error) {
      refusal = error as TenantLeaseError;
    }
    expect(refusal).toBeInstanceOf(TenantLeaseError);
    expect(refusal?.code).toBe("fenced_out");
    expect(refusal?.currentOwnerId).toBe("server-b");
    expect(refusal?.currentToken).toBe(bLease.token);

    // The refusal is durable, not cosmetic: the journal holds A's pre-steal write and nothing after.
    const journal = storeB.readFenced("acme");
    expect(journal).toHaveLength(1);
    expect(journal[0]?.ownerId).toBe("server-a");
    expect(journal[0]?.token).toBe(aLease.token);

    // And A now knows: the tenant was dropped locally and the control plane was told.
    expect(a.isHeld("acme")).toBe(false);
    expect(lost).toEqual([{ tenantId: "acme", reason: "fenced" }]);

    // B, meanwhile, writes normally.
    const entry = b.write("acme", { step: "b-owns-this-now" });
    expect(entry.token).toBe(bLease.token);
    expect(storeA.readFenced("acme")).toHaveLength(2);
  });

  it("P1b: a fenced owner's RENEW is refused and reported, not silently retried forever", () => {
    const lost: { tenantId: string; reason: TenantLeaseLossReason }[] = [];
    const a = managerA((tenantId, reason) => lost.push({ tenantId, reason }));
    const b = managerB();
    a.acquire("acme");

    clockB = clockA + TTL_MS + 1;
    b.acquire("acme");

    const outcome = a.renewAll();
    expect(outcome.renewed).toEqual([]);
    expect(outcome.lost).toEqual(["acme"]);
    expect(lost).toEqual([{ tenantId: "acme", reason: "renew_refused" }]);
    expect(a.held()).toEqual([]);
  });

  it("an uncontested owner keeps writing past its own expiry: expiry authorizes takeover, it is not itself a fence", () => {
    const a = managerA();
    a.acquire("acme");
    clockA += TTL_MS * 10;
    // Nobody stole it, so A's token is still the current authority. Losing writes here would mean a
    // slow-but-alone server destroys its own work over a clock.
    expect(() => a.write("acme", { step: "slow-but-alone" })).not.toThrow();
  });

  it("renewing inside the TTL keeps ownership and blocks the other server", () => {
    const a = managerA();
    const b = managerB();
    const first = a.acquire("acme");

    clockA += TTL_MS - 1_000;
    const renewed = a.renew("acme");
    expect(renewed.token).toBe(first.token);
    expect(renewed.expiresAtMs).toBe(clockA + TTL_MS);

    clockB = clockA + 1_000;
    expect(b.tryAcquire("acme")).toBeUndefined();
  });

  it("release hands over immediately, without waiting out the TTL", () => {
    const a = managerA();
    const b = managerB();
    const aLease = a.acquire("acme");
    a.release("acme");
    expect(a.isHeld("acme")).toBe(false);

    const bLease = b.acquire("acme");
    expect(bLease.token).toBeGreaterThan(aLease.token);
    expect(bLease.tenantId).toBe("acme");
  });

  it("P2: tokens are monotonic across handover, re-acquire, release, AND a full store restart", () => {
    const seen: number[] = [];
    const a = managerA();
    const b = managerB();

    seen.push(a.acquire("acme").token);
    // Re-acquiring our OWN tenant still mints a new epoch, fencing anything in flight under the old.
    const reacquired = a.acquire("acme");
    seen.push(reacquired.token);

    clockB = clockA + TTL_MS + 1;
    seen.push(b.acquire("acme").token);
    b.release("acme");

    clockA = clockB + 1;
    seen.push(a.acquire("acme").token);
    a.release("acme");

    // Restart every handle: a naive store that deleted released rows would re-mint token 1 here and
    // silently un-fence every stale writer that still holds an old token.
    storeA.close();
    storeB.close();
    storeA = createTenantLeaseSqliteStore({ databasePath });
    storeB = createTenantLeaseSqliteStore({ databasePath });
    clockA += 1;
    seen.push(managerA().acquire("acme").token);

    for (let index = 1; index < seen.length; index += 1) {
      expect(seen[index]).toBeGreaterThan(seen[index - 1] as number);
    }
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("a stale token from BEFORE a same-owner re-acquire is fenced too", () => {
    const a = managerA();
    const first = a.acquire("acme");
    a.acquire("acme"); // new epoch, higher token

    expect(() =>
      storeA.appendFenced({
        tenantId: "acme",
        ownerId: "server-a",
        token: first.token,
        nowMs: clockA,
        payload: { step: "in-flight-under-old-epoch" }
      })
    ).toThrowError(TenantLeaseError);
  });

  it("tenants are independent: owning one says nothing about another", () => {
    const a = managerA();
    const b = managerB();
    a.acquire("acme");
    const bHeld = b.acquire("globex");

    expect(a.held().map((lease) => lease.tenantId)).toEqual(["acme"]);
    expect(bHeld.tenantId).toBe("globex");
    expect(() => b.write("acme", { nope: true })).toThrowError(TenantLeaseError);
    expect(() => a.write("globex", { nope: true })).toThrowError(TenantLeaseError);
  });

  it("the journal round-trips payloads in order, per tenant, with cursor reads", () => {
    const a = managerA();
    a.acquire("acme");
    a.acquire("globex");
    a.write("acme", { n: 1 });
    a.write("globex", { other: true });
    const second = a.write("acme", { n: 2 });

    const acme = a.read("acme");
    expect(acme.map((entry) => entry.payload)).toEqual([{ n: 1 }, { n: 2 }]);
    expect(a.read("acme", acme[0]?.seq)).toEqual([acme[1]]);
    expect(second.seq).toBeGreaterThan(acme[0]?.seq as number);
    expect(a.read("globex").map((entry) => entry.payload)).toEqual([{ other: true }]);
  });

  it("refuses writes for a tenant this server never took", () => {
    const a = managerA();
    let code: string | undefined;
    try {
      a.write("never-owned", { nope: true });
    } catch (error) {
      code = (error as TenantLeaseError).code;
    }
    expect(code).toBe("not_holder");
  });

  it("rejects a renew cadence at or above the TTL instead of self-fencing later", () => {
    expect(() =>
      createTenantLeaseManager({
        store: storeA,
        ownerId: "server-a",
        ttlMs: 10_000,
        renewIntervalMs: 10_000,
        clock: () => clockA
      })
    ).toThrowError(/renewIntervalMs/);
  });

  it("rejects malformed identifiers rather than persisting them", () => {
    const a = managerA();
    expect(() => a.acquire("")).toThrowError(TenantLeaseError);
    expect(() => a.acquire("bad id")).toThrowError(TenantLeaseError);
    expect(() => a.acquire("x".repeat(300))).toThrowError(TenantLeaseError);
  });

  it("a closed store refuses further use instead of silently doing nothing", () => {
    const store = createTenantLeaseSqliteStore({ databasePath: path.join(dir, "closed.sqlite") });
    store.close();
    store.close(); // idempotent
    expect(() => store.read("acme")).toThrowError(TenantLeaseError);
  });
});

describe("tenant lease: the shared cross-backend conformance suite", () => {
  it("SQLite passes every case the live Postgres backend passes", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omega-tenant-lease-conformance-"));
    const databasePath = path.join(dir, "conformance.sqlite");
    try {
      const report = runTenantLeaseConformance({
        label: "sqlite:file",
        openStore: () => createTenantLeaseSqliteStore({ databasePath })
      });
      expect(report.supportsMultiWriter).toBe(true);
      expect(report.failed, summarizeTenantLeaseConformance(report)).toBe(0);
      expect(report.total).toBeGreaterThanOrEqual(12);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names an in-memory store as a single-process fixture in its own report", () => {
    const report = runTenantLeaseConformance({
      label: "sqlite:memory",
      openStore: () => createTenantLeaseSqliteStore({ databasePath: ":memory:" })
    });
    // A process-private database cannot prove anything about two servers, and the report says so
    // rather than letting a green number imply a guarantee it never tested.
    expect(report.supportsMultiWriter).toBe(false);
    expect(summarizeTenantLeaseConformance(report)).toContain("SINGLE-PROCESS");
  });
});
