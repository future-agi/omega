import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createAgentSociety } from "./agent-communication.js";
import {
  FileSharedMemoryPlanePersistence,
  InMemorySharedMemoryPlanePersistence,
  SharedMemoryPlaneError,
  createSharedMemoryPlane,
  type SharedMemoryPlanePersistence
} from "./shared-memory-plane.js";

/**
 * The persistence seams of the shared plane, with real files: a snapshot that is corrupt must refuse to
 * load (and say so), a lock left by a dead process must not wedge the plane, a lock held by a live one
 * must, a snapshot must never cross a tenant or society, and a plane with no tenant is refused.
 */
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const root = () => { const r = mkdtempSync(join(tmpdir(), "omega-smp-persist-")); roots.push(r); return r; };

const society = (id = "soc") => createAgentSociety({
  id, purpose: "persist",
  members: [{ endpoint: { id: "ep_a", kind: "agent" as const, agentId: "a" }, role: "member" }],
  createdAt: "2026-01-01T00:00:00.000Z"
});
const policy = (societyId = "soc", tenantId = "t") => ({ scopes: { private: { read: true, write: true }, society: { read: true, write: true }, shared: { read: true, write: true } }, societyId, tenantId });
const make = (persistence: SharedMemoryPlanePersistence | undefined, over: { society?: string; tenant?: string } = {}) =>
  createSharedMemoryPlane({ society: society(over.society), policy: policy(over.society ?? "soc", over.tenant ?? "t"), ...(persistence !== undefined ? { persistence } : {}) });
const ctx = (tenantId = "t", societyId = "soc") => ({ agentId: "a", societyId, tenantId });
const codeOf = async (fn: () => Promise<unknown> | unknown): Promise<string> => {
  try { await fn(); } catch (e) { return e instanceof SharedMemoryPlaneError ? e.code : `other:${String((e as Error).message).slice(0, 80)}`; }
  return "none";
};

describe("durable snapshots", () => {
  it("a second plane over the same directory sees what the first wrote; another tenant or society does not", async () => {
    const dir = root();
    const first = make(new FileSharedMemoryPlanePersistence(dir));
    await first.appendShared({ content: "launch is thursday", tags: ["plan"] }, ctx());
    const second = make(new FileSharedMemoryPlanePersistence(dir));
    expect((await second.retrieve("launch", ctx(), 5)).map((h) => h.content)).toEqual(["launch is thursday"]);

    const otherTenant = make(new FileSharedMemoryPlanePersistence(dir), { tenant: "t2" });
    expect(await otherTenant.retrieve("launch", ctx("t2"), 5)).toEqual([]);
    const otherSociety = make(new FileSharedMemoryPlanePersistence(dir), { society: "soc2" });
    expect(await otherSociety.retrieve("launch", ctx("t", "soc2"), 5)).toEqual([]);
    expect(readdirSync(dir).filter((f) => f.endsWith(".json"))).toHaveLength(3); // one snapshot per (tenant, society)
    // the file name is a hash, never the raw tenant / society id
    expect(readdirSync(dir).join(" ")).not.toMatch(/soc|\bt\b/);
  });

  it("a corrupt snapshot is refused with persistence_corrupt, and the file is left for inspection", async () => {
    const dir = root();
    const first = make(new FileSharedMemoryPlanePersistence(dir));
    await first.appendShared({ content: "x", tags: [] }, ctx());
    const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))!);
    writeFileSync(file, "{ this is not json");
    const persistence = new FileSharedMemoryPlanePersistence(dir);
    expect(await codeOf(() => persistence.load({ tenantId: "t", societyId: "soc" }))).toBe("persistence_corrupt");
    expect(await codeOf(async () => make(persistence).retrieve("x", ctx(), 5))).not.toBe("none");
    expect(readFileSync(file, "utf8")).toBe("{ this is not json");
  });

  it("a save under another scope's key is refused (a snapshot can never cross tenants), by both implementations", async () => {
    const snapshotOf = async () => {
      const p = new InMemorySharedMemoryPlanePersistence();
      const plane = make(p);
      await plane.appendShared({ content: "x", tags: [] }, ctx());
      return (await p.load({ tenantId: "t", societyId: "soc" }))!;
    };
    const snapshot = await snapshotOf();
    for (const p of [new InMemorySharedMemoryPlanePersistence(), new FileSharedMemoryPlanePersistence(root())]) {
      expect(await codeOf(() => p.save({ tenantId: "other", societyId: "soc" }, snapshot))).toBe("scope_mismatch");
      expect(await codeOf(() => p.save({ tenantId: "t", societyId: "other" }, snapshot))).toBe("scope_mismatch");
      expect(await p.load({ tenantId: "other", societyId: "soc" })).toBeUndefined();
    }
  });

  it("no snapshot yet loads as undefined; the in-memory implementation returns copies", async () => {
    expect(await new FileSharedMemoryPlanePersistence(join(root(), "nested")).load({ tenantId: "t", societyId: "soc" })).toBeUndefined();
    const p = new InMemorySharedMemoryPlanePersistence();
    expect(await p.load({ tenantId: "t", societyId: "soc" })).toBeUndefined();
    await make(p).appendShared({ content: "x", tags: [] }, ctx());
    const a = (await p.load({ tenantId: "t", societyId: "soc" }))!;
    a.versionCounter = 999;
    expect((await p.load({ tenantId: "t", societyId: "soc" }))!.versionCounter).not.toBe(999);
  });
});

describe("the file lock", () => {
  it("a lock left by a dead process is cleared and the plane proceeds", async () => {
    const dir = root();
    const first = make(new FileSharedMemoryPlanePersistence(dir));
    await first.appendShared({ content: "before", tags: [] }, ctx());
    const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))!);
    mkdirSync(`${file}.lock`);
    writeFileSync(`${file}.lock/owner.json`, JSON.stringify({ pid: 2_000_000_000, createdAt: "2020-01-01T00:00:00.000Z" })); // no such pid
    const next = make(new FileSharedMemoryPlanePersistence(dir));
    await next.appendShared({ content: "after", tags: [] }, ctx());
    expect((await make(new FileSharedMemoryPlanePersistence(dir)).retrieve("after", ctx(), 5)).map((h) => h.content).sort()).toEqual(["after", "before"]); // the earlier write survived the stale lock
    expect(readdirSync(dir).filter((f) => f.endsWith(".lock"))).toEqual([]);
  });

  it("an ownerless lock directory that has aged past the stale window is cleared", async () => {
    const dir = root();
    const persistence = new FileSharedMemoryPlanePersistence(dir);
    const plane = make(persistence);
    await plane.appendShared({ content: "seed", tags: [] }, ctx());
    const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))!);
    mkdirSync(`${file}.lock`);
    const { utimesSync } = await import("node:fs");
    const old = new Date(Date.now() - 120_000);
    utimesSync(`${file}.lock`, old, old); // older than the 30 s stale window, no owner file
    await plane.appendShared({ content: "proceeds", tags: [] }, ctx());
    expect((await make(new FileSharedMemoryPlanePersistence(dir)).retrieve("proceeds", ctx(), 5)).map((h) => h.content).sort()).toEqual(["proceeds", "seed"]);
  });
});

describe("policy", () => {
  it("a plane with no tenant is refused: shared Society memory is tenant-scoped", () => {
    expect(() => createSharedMemoryPlane({ society: society(), policy: { ...policy(), tenantId: "  " } })).toThrow(/tenantId is required/);
    try {
      createSharedMemoryPlane({ society: society(), policy: { ...policy(), tenantId: undefined as never } });
    } catch (e) {
      expect((e as SharedMemoryPlaneError).code).toBe("tenant_scope_required");
    }
  });

  it("a durable plane cannot roll back a promotion (documented as unsupported), and says so", async () => {
    const plane = make(new InMemorySharedMemoryPlanePersistence());
    expect(await codeOf(() => plane.rollback("anything"))).toBe("unsupported_persistent_operation");
  });
});
