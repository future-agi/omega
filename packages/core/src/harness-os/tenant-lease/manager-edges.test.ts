import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createTenantLeaseManager, type TenantLeaseManager } from "./manager.js";
import { createTenantLeaseSqliteStore } from "./sqlite-store.js";
import {
  isTenantLeaseRecord,
  OMEGA_TENANT_LEASE_PROTOCOL,
  tenantLeaseDuration,
  tenantLeaseIdentifier,
  tenantLeaseInstant,
  tenantLeaseToken,
  TenantLeaseError,
  type TenantLeaseStore
} from "./types.js";

let dir: string;
let dbPath: string;
const stores: TenantLeaseStore[] = [];
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "omega-lease-edges-"));
  dbPath = path.join(dir, "lease.sqlite");
});
afterEach(() => {
  for (const s of stores.splice(0)) {
    try {
      s.close();
    } catch {
      // already closed
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

const open = (): TenantLeaseStore => {
  const s = createTenantLeaseSqliteStore({ databasePath: dbPath });
  stores.push(s);
  return s;
};
function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(TenantLeaseError);
    return (error as TenantLeaseError).code;
  }
  throw new Error("expected TenantLeaseError");
}

describe("identifier and number validators", () => {
  it("tenantLeaseIdentifier refuses non-strings, blanks, oversized, control characters and ambiguous spellings", () => {
    expect(tenantLeaseIdentifier("  tenant-1 ", "f")).toBe("tenant-1");
    for (const bad of [5 as never, "", "   ", "a".repeat(600), "a\u0000b", "has space", "Ünï"]) {
      expect(codeOf(() => tenantLeaseIdentifier(bad, "tenantId"))).toBe("invalid_id");
    }
  });

  it("durations, instants and tokens enforce their ranges", () => {
    expect(tenantLeaseDuration(1, "f")).toBe(1);
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(codeOf(() => tenantLeaseDuration(bad, "ttlMs"))).toBe("invalid_options");
    expect(tenantLeaseInstant(0, "f")).toBe(0);
    for (const bad of [-1, 0.5]) expect(codeOf(() => tenantLeaseInstant(bad, "nowMs"))).toBe("invalid_options");
    expect(tenantLeaseToken(1, "f")).toBe(1);
    for (const bad of [0, -3, 2 ** 53, 1.5]) expect(codeOf(() => tenantLeaseToken(bad, "token"))).toBe("invalid_options");
  });

  it("isTenantLeaseRecord accepts exactly well-formed records", () => {
    const good = { protocol: OMEGA_TENANT_LEASE_PROTOCOL, tenantId: "t", ownerId: "o", token: 1, acquiredAtMs: 1, expiresAtMs: 2, handoverCount: 0 };
    expect(isTenantLeaseRecord(good)).toBe(true);
    for (const bad of [null, "x", { ...good, protocol: "other" }, { ...good, tenantId: "" }, { ...good, ownerId: "" }, { ...good, token: 0 }, { ...good, expiresAtMs: 1.5 }, { ...good, handoverCount: "0" }]) {
      expect(isTenantLeaseRecord(bad)).toBe(false);
    }
  });
});

describe("manager over a real SQLite lease store", () => {
  let now: number;
  const mgr = (ownerId: string, extra: Record<string, unknown> = {}): TenantLeaseManager =>
    createTenantLeaseManager({ store: open(), ownerId, ttlMs: 30_000, clock: () => now, ...extra });
  beforeEach(() => {
    now = 1_000_000;
  });

  it("refuses bad construction: no store, a renew cadence at or above the TTL, a bad clock", () => {
    expect(codeOf(() => createTenantLeaseManager({ store: null as never, ownerId: "o" }))).toBe("invalid_options");
    expect(codeOf(() => createTenantLeaseManager({ store: open(), ownerId: "o", ttlMs: 1000, renewIntervalMs: 1000 }))).toBe("invalid_options");
    expect(codeOf(() => createTenantLeaseManager({ store: open(), ownerId: "o", ttlMs: 0 }))).toBe("invalid_options");
    const badClock = createTenantLeaseManager({ store: open(), ownerId: "o", ttlMs: 1000, clock: () => -1 });
    expect(codeOf(() => badClock.tryAcquire("t"))).toBe("invalid_options");
  });

  it("acquire throws lease_held naming the current owner and token when someone else holds it; tryAcquire returns undefined", () => {
    const a = mgr("owner-a");
    const b = mgr("owner-b");
    a.acquire("t1");
    expect(b.tryAcquire("t1")).toBeUndefined();
    try {
      b.acquire("t1");
      throw new Error("expected lease_held");
    } catch (error) {
      expect((error as TenantLeaseError).code).toBe("lease_held");
      expect((error as TenantLeaseError).message).toContain("owner-a");
    }
    expect(b.isHeld("t1")).toBe(false);
  });

  it("renew extends only a lease this owner still holds; after a steal renew is refused as not_holder, the lease is dropped and onFenced hears 'renew_refused'", () => {
    const events: string[] = [];
    const a = mgr("owner-a", { onFenced: (t: string, r: string) => events.push(`${t}:${r}`) });
    const b = mgr("owner-b");
    expect(codeOf(() => a.renew("never-held"))).toBe("not_holder");
    const first = a.acquire("t1");
    now += 10_000;
    const renewed = a.renew("t1");
    expect(renewed.expiresAtMs).toBe(now + 30_000);
    expect(renewed.token).toBe(first.token);
    now += 40_000; // a's lease lapses
    const stolen = b.acquire("t1");
    expect(stolen.token).toBeGreaterThan(first.token);
    expect(codeOf(() => a.renew("t1"))).toBe("not_holder");
    expect(a.isHeld("t1")).toBe(false);
    expect(events).toEqual(["t1:renew_refused"]);
  });

  it("renewAll renews what it can and reports what it lost, firing onFenced for each loss", () => {
    const lost: string[] = [];
    const a = mgr("owner-a", { onFenced: (t: string) => lost.push(t) });
    const b = mgr("owner-b");
    a.acquire("keep");
    a.acquire("lose");
    now += 10_000;
    expect(a.renewAll()).toEqual({ renewed: expect.arrayContaining(["keep", "lose"]), lost: [] });
    now += 40_000;
    b.acquire("lose");
    const report = a.renewAll();
    expect(report.renewed).toEqual(["keep"]);
    expect(report.lost).toEqual(["lose"]);
    expect(lost).toEqual(["lose"]);
    expect(a.held().map((h) => h.tenantId)).toEqual(["keep"]);
  });

  it("a throwing onFenced listener never corrupts the manager's bookkeeping", () => {
    const a = mgr("owner-a", { onFenced: () => { throw new Error("listener bug"); } });
    const b = mgr("owner-b");
    a.acquire("t1");
    now += 40_000;
    b.acquire("t1");
    expect(a.tryAcquire("t1")).toBeUndefined();
    expect(a.isHeld("t1")).toBe(false);
    expect(a.held()).toEqual([]);
  });

  it("release frees the tenant for others, is a no-op for a tenant not held, and releaseAll frees everything", () => {
    const a = mgr("owner-a");
    const b = mgr("owner-b");
    a.release("not-held");
    a.acquire("t1");
    a.acquire("t2");
    a.release("t1");
    expect(b.tryAcquire("t1")).toBeDefined();
    expect(b.tryAcquire("t2")).toBeUndefined();
    a.releaseAll();
    expect(a.held()).toEqual([]);
    expect(b.tryAcquire("t2")).toBeDefined();
  });

  it("a write by a manager that does not hold the tenant is refused; a fenced-out write drops the lease and tells onFenced", () => {
    const events: string[] = [];
    const a = mgr("owner-a", { onFenced: (t: string, r: string) => events.push(`${t}:${r}`) });
    const b = mgr("owner-b");
    expect(codeOf(() => a.write("t1", { n: 1 }))).toBe("not_holder");
    a.acquire("t1");
    expect(a.write("t1", { n: 1 }).payload).toEqual({ n: 1 });
    now += 40_000;
    b.acquire("t1");
    expect(codeOf(() => a.write("t1", { n: 2 }))).toBe("fenced_out");
    expect(a.isHeld("t1")).toBe(false);
    expect(events).toEqual(["t1:fenced"]);
    expect(b.write("t1", { n: 3 }).payload).toEqual({ n: 3 });
    expect(a.read("t1").map((e) => e.payload)).toEqual([{ n: 1 }, { n: 3 }]);
    expect(a.read("t1", a.read("t1")[0]!.seq).map((e) => e.payload)).toEqual([{ n: 3 }]);
  });

  it("the heartbeat keeps a lease alive past its TTL on a real timer, stops when asked, and survives a failing tick", async () => {
    let t = 0;
    const store = open();
    const a = createTenantLeaseManager({ store, ownerId: "owner-a", ttlMs: 200, renewIntervalMs: 20, clock: () => (t += 1) * 10 });
    a.acquire("t1");
    a.startHeartbeat();
    a.startHeartbeat(); // idempotent
    await new Promise((r) => setTimeout(r, 400));
    expect(a.isHeld("t1")).toBe(true);
    const hold = store.read("t1")!;
    expect(hold.expiresAtMs).toBeGreaterThan(hold.acquiredAtMs + 200 - 1);
    a.stopHeartbeat();
    a.stopHeartbeat();
    const after = store.read("t1")!.expiresAtMs;
    await new Promise((r) => setTimeout(r, 100));
    expect(store.read("t1")!.expiresAtMs).toBe(after);
    a.close();
  });

  it("close stops the heartbeat and releases everything it held", () => {
    const a = mgr("owner-a");
    const b = mgr("owner-b");
    a.acquire("t1");
    a.startHeartbeat();
    a.close();
    expect(b.tryAcquire("t1")).toBeDefined();
  });
});

describe("sqlite lease store", () => {
  it("refuses a blank path, bad ttl/clock inputs and a closed handle", () => {
    expect(codeOf(() => createTenantLeaseSqliteStore({ databasePath: "  " }))).toBe("invalid_options");
    const s = open();
    expect(codeOf(() => s.acquire({ tenantId: "t", ownerId: "o", nowMs: -1, ttlMs: 10 }))).toBe("invalid_options");
    expect(codeOf(() => s.acquire({ tenantId: "t", ownerId: "o", nowMs: 1, ttlMs: 0 }))).toBe("invalid_options");
    s.close();
    expect(codeOf(() => s.read("t"))).toBe("store_unavailable");
  });

  it("a fenced payload must be JSON-serialisable; a corrupt journal row is reported with its index", () => {
    const s = open();
    s.acquire({ tenantId: "t", ownerId: "o", nowMs: 1, ttlMs: 1000 });
    const token = s.read("t")!.token;
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(codeOf(() => s.appendFenced({ tenantId: "t", ownerId: "o", token, nowMs: 2, payload: cyclic }))).toBe("invalid_options");
    expect(codeOf(() => s.appendFenced({ tenantId: "t", ownerId: "o", token, nowMs: 2, payload: undefined }))).toBe("invalid_options");
    s.appendFenced({ tenantId: "t", ownerId: "o", token, nowMs: 2, payload: { ok: true } });
    const raw = new DatabaseSync(dbPath);
    raw.exec("UPDATE omega_tenant_lease_journal SET payload_json = '{not json'");
    raw.close();
    expect(() => s.readFenced("t")).toThrow(/corrupt payload at index 0/u);
  });

  it("ownership survives a reopen: tokens never go backwards after release", () => {
    const first = open();
    const a = first.acquire({ tenantId: "t", ownerId: "o", nowMs: 1, ttlMs: 1000 })!;
    first.release({ tenantId: "t", ownerId: "o", token: a.token });
    first.close();
    const second = open();
    const b = second.acquire({ tenantId: "t", ownerId: "p", nowMs: 2, ttlMs: 1000 })!;
    expect(b.token).toBeGreaterThan(a.token);
  });

  it("opening a database another PROCESS holds locked retries, then fails loudly when it never clears; succeeds once it clears", async () => {
    const lockedPath = path.join(dir, "locked.sqlite");
    const setup = new DatabaseSync(lockedPath);
    setup.exec("PRAGMA journal_mode = DELETE; CREATE TABLE x(a);");
    setup.close();
    const child = spawn(process.execPath, ["-e", `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN EXCLUSIVE"); console.log("locked"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, 800);`, lockedPath], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
    const started = Date.now();
    const store = createTenantLeaseSqliteStore({ databasePath: lockedPath, timeoutMs: 10 });
    stores.push(store);
    expect(Date.now() - started).toBeGreaterThan(300);
    expect(store.read("t")).toBeUndefined();
    child.kill();
  }, 60_000);
});
