import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileContextRepairPolicyStore,
  type ContextRepairPolicyCreateInput,
  type ContextRepairPolicyRecord,
  type ContextVersionRepairPolicyApplication
} from "./contexts.js";
import { SqliteContextRepairPolicyStore } from "./sqlite.js";

/**
 * Known issue 55: `omega context repair-policy-rollback --execute` persisted a rollback in two writes (promote the earlier
 * version, then retire the current one), so a stop between them left the current record superseded but not retired.
 * `promoteAndRetire` makes both changes in one write: both land, or neither does.
 */
const writes = vi.hoisted(() => ({ count: 0, fail: false }));
vi.mock("./harness-os/runtime/persistence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./harness-os/runtime/persistence.js")>();
  return {
    ...actual,
    writeJsonAtomicSync: (...args: Parameters<typeof actual.writeJsonAtomicSync>) => {
      writes.count += 1;
      if (writes.fail) throw new Error("the disk is full");
      return actual.writeJsonAtomicSync(...args);
    }
  };
});

const INSTANT = "2026-09-10T12:00:00.000Z";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  writes.count = 0;
  writes.fail = false;
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function input(suffix: string): ContextRepairPolicyCreateInput {
  const application: ContextVersionRepairPolicyApplication = {
    id: `application-${suffix}`,
    rehearsalId: `rehearsal-${suffix}`,
    planId: "plan",
    comparisonId: "comparison",
    before: "context-before",
    after: `context-after-${suffix}`,
    generatedAt: INSTANT,
    policyId: "rollback-policy",
    status: "applied",
    decision: "promote_candidate",
    applied: true,
    dryRun: false,
    applyReady: true,
    candidateContextRecordId: `context-after-${suffix}`,
    rollbackContextRecordId: "context-before",
    evidenceRefs: [`evidence-${suffix}`],
    policyPatch: { preferredContextRecordId: `context-after-${suffix}` },
    checks: [],
    summary: "Rollback write fixture"
  };
  return { application, policyId: "rollback-policy", status: "promoted", ownerId: "owner" };
}

type RollbackStore = FileContextRepairPolicyStore | SqliteContextRepairPolicyStore;

async function open(kind: "file" | "sqlite"): Promise<{ store: RollbackStore; reopen: () => Promise<RollbackStore> }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ki55-rollback-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  if (kind === "file") {
    const file = path.join(dir, "policies.json");
    return { store: new FileContextRepairPolicyStore(file), reopen: async () => new FileContextRepairPolicyStore(file) };
  }
  const database = path.join(dir, "policies.sqlite");
  const store = await SqliteContextRepairPolicyStore.open(database);
  cleanups.push(() => store.close());
  return {
    store,
    reopen: async () => {
      const again = await SqliteContextRepairPolicyStore.open(database);
      cleanups.push(() => again.close());
      return again;
    }
  };
}

async function twoVersions(store: RollbackStore): Promise<{ v1: ContextRepairPolicyRecord; v2: ContextRepairPolicyRecord }> {
  const v1 = await store.save(input("v1"));
  const v2 = await store.save(input("v2"));
  expect((await store.get(v1.id))?.status).toBe("superseded");
  expect((await store.get(v2.id))?.status).toBe("promoted");
  return { v1, v2 };
}

const statuses = async (store: RollbackStore, ids: readonly string[]) =>
  Promise.all(ids.map(async (id) => (await store.get(id))?.status));

describe.each(["file", "sqlite"] as const)("%s context repair policy store: a rollback's two changes", (kind) => {
  it("promotes the earlier version and retires the current one together", async () => {
    const { store, reopen } = await open(kind);
    const { v1, v2 } = await twoVersions(store);
    const [promoted, retired] = await store.promoteAndRetire(
      v1.id, { reviewerId: "ops", reviewNotes: `Rollback from ${v2.id}.`, metadata: { rollbackFromPolicyRecordId: v2.id } },
      v2.id, { reviewerId: "ops", reviewNotes: `Rolled back to ${v1.id}.`, metadata: { rolledBackToPolicyRecordId: v1.id } }
    );
    expect(promoted).toMatchObject({ id: v1.id, status: "promoted", reviewerId: "ops", metadata: { rollbackFromPolicyRecordId: v2.id } });
    expect(retired).toMatchObject({ id: v2.id, status: "retired", reviewerId: "ops", metadata: { rolledBackToPolicyRecordId: v1.id } });
    expect(await statuses(await reopen(), [v1.id, v2.id])).toEqual(["promoted", "retired"]);
  });

  it("changes nothing when the record to retire is not there", async () => {
    const { store, reopen } = await open(kind);
    const { v1, v2 } = await twoVersions(store);
    await expect(store.promoteAndRetire(v1.id, { reviewerId: "ops" }, "context-repair-policy-missing", { reviewerId: "ops" }))
      .rejects.toThrow(/not found: context-repair-policy-missing/);
    expect(await statuses(await reopen(), [v1.id, v2.id])).toEqual(["superseded", "promoted"]);
  });
});

describe("file context repair policy store: a rollback's write", () => {
  it("writes the policy file once, so a failed write leaves both records as they were", async () => {
    const { store, reopen } = await open("file");
    const { v1, v2 } = await twoVersions(store);
    writes.count = 0;
    writes.fail = true;
    await expect(store.promoteAndRetire(v1.id, { reviewerId: "ops" }, v2.id, { reviewerId: "ops" })).rejects.toThrow(/the disk is full/);
    expect(writes.count).toBe(1);
    writes.fail = false;
    expect(await statuses(await reopen(), [v1.id, v2.id])).toEqual(["superseded", "promoted"]);
    writes.count = 0;
    await store.promoteAndRetire(v1.id, { reviewerId: "ops" }, v2.id, { reviewerId: "ops" });
    expect(writes.count).toBe(1);
    expect(await statuses(await reopen(), [v1.id, v2.id])).toEqual(["promoted", "retired"]);
  });
});
