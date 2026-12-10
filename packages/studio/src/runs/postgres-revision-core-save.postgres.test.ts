// Owner-conditional save of core's run record on the Postgres run records: two handles (two pools) on one schema, as two
// replicas share one database. runs.saveIfOwned(id, { runtime, attempt }, build) is saveIf plus an ownership predicate
// checked INSIDE the save's own transaction, before the record is read: the exact runtime/incarnation, a live
// active/draining lease on the database clock, and the indexed attempt must all match before the builder runs. A refusal
// rejects with an ownership error and writes nothing; success keeps saveIf's result semantics.
// The method is loaded through Reflect so a missing one is an assertion failure, not a collection error.
// Runs only when OMEGA_TEST_POSTGRES_URL names a database; without it the suite is reported skipped, never green.
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow, WorkflowRunCreate, WorkflowRunRecord } from "@omega/core";
import { openPostgresPool, type PostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import type { StudioRunOwner, StudioRunStart } from "./run-index.js";
import { openStudioRunStoreUrl, type StudioRunStoreUrlStores } from "./run-store-url.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";

type RevisionOwner = StudioRunOwner & { readonly runtime: RuntimeIdentity };
type ExpectedOwner = Pick<RevisionOwner, "runtime" | "attempt">;
type SaveIfOwned = (
  id: string,
  expectedOwner: ExpectedOwner,
  build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined | Promise<WorkflowRunCreate | undefined>
) => Promise<WorkflowRunRecord | undefined>;

const url = process.env.OMEGA_TEST_POSTGRES_URL;
let cases = 0;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const at = "2026-11-15T00:00:00.000Z";
const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
const workflow: AgentWorkflow = { id: "core-owner-flow", name: "Core owner flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const legacy: StudioRunOwner = { pid: process.pid, server: "core-save-server", attempt: "legacy-attempt" };
const owner = (): RevisionOwner => ({
  ...legacy,
  attempt: "owned-attempt",
  runtime: { deploymentId: "core-save-deployment", revision: 1, runtimeId: "core-save-runtime", incarnation: "boot-1" }
});
const start = (id: string): StudioRunStart => ({
  id, workflowId: workflow.id, traceId, executionId: id, createdAt: at, startedAt: at,
  workflow, input: { input: "fixture" }, steps: [], checkpoints: []
});
function record(id: string, output: string, status: "waiting" | "succeeded" = "succeeded"): WorkflowRunCreate {
  return {
    workflow, input: { input: "fixture" }, createdAt: at,
    run: {
      id, workflowId: workflow.id, traceId, status, startedAt: at, endedAt: "2026-11-15T00:00:01.000Z",
      supersteps: 0, output, steps: [], checkpoints: []
    },
    metadata: { fixture: output }
  };
}

interface Handle extends StudioRunStoreUrlStores { readonly schema: string; readonly sql: PostgresPool }

async function pair(): Promise<{ first: Handle; second: Handle }> {
  const schema = `omega_core_save_${String(process.pid)}_${String(cases += 1)}`;
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const open = async (): Promise<Handle> => {
    const stores = await openStudioRunStoreUrl(url!, { schema });
    const sql = await openPostgresPool(url!, schema, 4);
    cleanups.push(async () => { await sql.end(); await stores.close(); });
    return Object.assign(Object.create(null) as object, stores, { schema, sql }) as Handle;
  };
  const first = await open();
  const second = await open();
  return { first, second };
}

const ACTIVE_FOR = 300_000;
/** A lease on the database clock: registered through the lease seam, then moved to `phase` (the seam registers 'prepared'). */
async function lease(store: Handle, runtime: RuntimeIdentity, phase: "active" | "draining" = "active"): Promise<void> {
  expect(await store.store.index.leases.register(runtime, ACTIVE_FOR)).toBe(1);
  await store.sql.query("UPDATE studio_runtime_leases SET phase = $1 WHERE identity = $2", [phase, runtimeKey(runtime)]);
}
async function fixture(seedCore = true) {
  const { first, second } = await pair();
  // Seed through the unchanged legacy path BEFORE assigning revision ownership.
  if (seedCore) {
    await first.store.index.start(start("run"), legacy);
    await first.runs.save(record("run", "original", "waiting"));
  }
  const a = owner();
  await lease(first, a.runtime);
  await first.store.index.start(start("run"), a);
  expect((await second.store.index.get("run"))?.owner).toEqual(a);
  return { first, second, a };
}
function ownedSave(store: Handle): SaveIfOwned {
  const method: unknown = Reflect.get(store.runs, "saveIfOwned");
  expect(typeof method, "core runs.saveIfOwned must check ownership inside its own save transaction").toBe("function");
  return (method as SaveIfOwned).bind(store.runs);
}
async function coreRow(store: Handle, id = "run"): Promise<unknown> {
  // Every stored column, the exact payload text and the row's version stamp: any write, even an identical one, shows.
  const { schema } = store;
  return (await store.sql.query(`SELECT id, status, created_at, record::text AS record_text, xmin::text AS version, ctid::text AS position
    FROM "${schema}".omega_workflow_runs WHERE id = $1`, [id])).rows[0];
}
async function refused(first: Handle, second: Handle, expected: ExpectedOwner): Promise<void> {
  // Resolve/assert the API outside rejects so a missing function cannot masquerade as a fenced save.
  const save = ownedSave(first);
  const before = await coreRow(second);
  let built = false;
  await expect(save("run", expected, () => {
    built = true;
    return record("run", "must-not-persist");
  })).rejects.toThrow(/ownership/i);
  expect(built, "refused ownership must not invoke the builder").toBe(false);
  expect(await coreRow(first)).toEqual(before);
  expect(await coreRow(second)).toEqual(before);
}
const settles = <T>(promise: Promise<T>): { readonly done: () => boolean } => {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  return { done: () => done };
};
const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });

describe.skipIf(url === undefined || url === "")("ownership inside core's Postgres workflow-run save transaction", () => {
  it("RED presence: exposes an owner-conditional save on the core run store (postgres)", async () => {
    const { first } = await pair();
    ownedSave(first);
  });

  it("RED behavior: refuses another live incarnation with the same runtime and attempt without changing core bytes (postgres)", async () => {
    const { first, second, a } = await fixture();
    const restarted: RevisionOwner = { ...a, runtime: { ...a.runtime, incarnation: "boot-2" } };
    await lease(second, restarted.runtime);
    // Both leases are live; only incarnation differs from the persisted owner (PID/server/attempt match).
    expect((await second.store.index.get("run"))?.owner).toEqual(a);
    await refused(first, second, restarted);
  });

  it("RED behavior: refuses a revoked lease without changing core bytes (postgres)", async () => {
    const { first, second, a } = await fixture();
    expect(await second.store.index.leases.expire(a.runtime, 1)).toBe(2);
    expect((await first.store.index.get("run"))?.owner).toEqual(a);
    await refused(first, second, a);
  });

  it("RED behavior: refuses an expired lease without changing core bytes (postgres)", async () => {
    const { first, second, a } = await fixture();
    // The persisted expiry is in the past on the DATABASE clock, not a sleep or a caller-authoritative clock.
    const moved = await second.sql.query(`UPDATE studio_runtime_leases SET expires_at = (extract(epoch from clock_timestamp()) * 1000)::bigint - 1
      WHERE identity = $1`, [runtimeKey(a.runtime)]);
    expect(moved.rowCount).toBe(1);
    expect((await first.sql.query(`SELECT phase, expires_at <= (extract(epoch from clock_timestamp()) * 1000)::bigint AS expired
      FROM studio_runtime_leases WHERE identity = $1`, [runtimeKey(a.runtime)])).rows[0]).toEqual({ phase: "active", expired: true });
    await refused(first, second, a);
  });

  it("RED behavior: refuses a different attempt under the exact live runtime without changing core bytes (postgres)", async () => {
    const { first, second, a } = await fixture();
    await refused(first, second, { ...a, attempt: "another-attempt" });
  });

  it("RED behavior: refuses a run owned by another revision even when the attempt matches without changing core bytes (postgres)", async () => {
    const { first, second, a } = await fixture();
    const b: RevisionOwner = { ...a, runtime: { ...a.runtime, revision: 2 } };
    await lease(second, b.runtime);
    await second.sql.query("UPDATE studio_runtime_leases SET phase = 'draining' WHERE identity = $1", [runtimeKey(a.runtime)]);
    await second.store.index.start(start("run"), b);
    expect((await first.store.index.get("run"))?.owner).toEqual(b);
    expect((await first.sql.query("SELECT phase FROM studio_runtime_leases WHERE identity = $1", [runtimeKey(a.runtime)])).rows[0]?.phase).toBe("draining");
    await refused(first, second, a);
  });

  it("RED behavior: refuses a revoked owner's first core insert and leaves the record absent (postgres)", async () => {
    const { first, second, a } = await fixture(false);
    expect(await coreRow(second)).toBeUndefined();
    expect(await second.store.index.leases.expire(a.runtime, 1)).toBe(2);
    await refused(first, second, a);
    expect(await second.runs.get("run")).toBeUndefined();
  });

  it("RED behavior: rechecks a lease revoked on B between the owner read and core save on A (postgres)", async () => {
    const { first, second, a } = await fixture();
    const save = ownedSave(first);
    const before = await coreRow(second);
    let built = false;
    // Read the owner on A -> peer revoke on B -> save on A: the snapshot's lease is checked again inside the save.
    const snapshot = (await first.store.index.get("run"))!.owner!;
    expect(snapshot).toEqual(a);
    const runtime = snapshot.runtime!;
    expect(await second.store.index.leases.expire(runtime, 1)).toBe(2);
    await expect(save("run", { attempt: snapshot.attempt, runtime }, () => {
      built = true;
      return record("run", "stale-snapshot");
    })).rejects.toThrow(/ownership/i);
    expect(built).toBe(false);
    expect(await coreRow(first)).toEqual(before);
    expect(await coreRow(second)).toEqual(before);
  });

  it("RED behavior: holds the save's transaction through the builder so a peer's revoke waits for it (postgres)", async () => {
    const { first, second, a } = await fixture();
    const save = ownedSave(first);
    const before = await coreRow(second);
    let builds = 0;
    let revoke: Promise<number> | undefined;
    let revoked: { readonly done: () => boolean } | undefined;
    const saved = await save("run", a, async (current) => {
      builds++;
      expect(current?.run.output).toBe("original");
      expect(await coreRow(second)).toEqual(before);
      // A peer revokes the lease while the builder runs: the lease was read under a share lock, so the revoke must wait.
      revoke = second.store.index.leases.expire(a.runtime, 1);
      revoked = settles(revoke);
      await pause(300);
      expect(revoked.done(), "the revoke must wait for the owned save to finish").toBe(false);
      return record("run", "locked-owner-save");
    });
    expect(builds).toBe(1);
    expect(saved?.run.output).toBe("locked-owner-save");
    expect(await second.runs.get("run")).toEqual(saved);
    // The lock is released after commit, and the revoke then goes through with the sequence it named.
    expect(await revoke).toBe(2);
  });

  it("RED behavior: rolls back a throwing core builder and releases the transaction without changing core bytes (postgres)", async () => {
    const { first, second, a } = await fixture();
    const save = ownedSave(first);
    const before = await coreRow(second);
    let builds = 0;
    await expect(save("run", a, (current) => {
      builds++;
      expect(current?.run.output).toBe("original");
      throw new Error("core builder failed");
    })).rejects.toThrow("core builder failed");
    expect(builds).toBe(1);
    expect(await coreRow(first)).toEqual(before);
    expect(await coreRow(second)).toEqual(before);
    expect(await second.store.index.leases.expire(a.runtime, 1)).toBe(2);
  });

  it("CONTROL: a live owner's core insert and replacement are visible through the other handle (postgres)", async () => {
    const { first, second, a } = await fixture(false);
    const save = ownedSave(first);
    const inserted = await save("run", a, (current) => {
      expect(current).toBeUndefined();
      return record("run", "live-first", "waiting");
    });
    expect(inserted?.run.output).toBe("live-first");
    expect(await second.runs.get("run")).toEqual(inserted);
    const replaced = await save("run", a, (current) => {
      expect(current).toEqual(inserted);
      return record("run", "live-replacement");
    });
    expect(replaced?.status).toBe("succeeded");
    expect(replaced?.run.output).toBe("live-replacement");
    expect(await second.runs.get("run")).toEqual(replaced);
    expect((await second.store.index.get("run"))?.owner).toEqual(a);
  });

  it("CONTROL: a live draining owner can save its existing attempt after admission moves to another revision (postgres)", async () => {
    const { first, second, a } = await fixture();
    const b: RevisionOwner = { ...a, runtime: { ...a.runtime, revision: 2, runtimeId: "second-runtime" } };
    await lease(second, b.runtime);
    // Admission moved to b: a's lease drains, and a's own run keeps its owner row.
    await second.sql.query("UPDATE studio_runtime_leases SET phase = 'draining' WHERE identity = $1", [runtimeKey(a.runtime)]);
    const saved = await ownedSave(first)("run", a, () => record("run", "draining-completed"));
    expect(saved?.run.output).toBe("draining-completed");
    expect(await second.runs.get("run")).toEqual(saved);
  });

  it("CONTROL: a legacy single-revision run with no runtime identity keeps ordinary save semantics (postgres)", async () => {
    const { first, second } = await pair();
    await first.store.index.start(start("legacy"), legacy);
    expect((await second.store.index.get("legacy"))?.owner?.runtime).toBeUndefined();
    const inserted = await first.runs.save(record("legacy", "legacy-first", "waiting"));
    expect(await second.runs.get("legacy")).toEqual(inserted);
    const replaced = await first.runs.save(record("legacy", "legacy-replacement"));
    expect(replaced.status).toBe("succeeded");
    expect(replaced.run.output).toBe("legacy-replacement");
    expect(await second.runs.get("legacy")).toEqual(replaced);
    expect((await second.sql.query("SELECT COUNT(*)::integer AS n FROM omega_workflow_runs WHERE id = $1", ["legacy"])).rows[0]?.n).toBe(1);
    expect((await second.sql.query("SELECT COUNT(*)::integer AS n FROM studio_runtime_leases")).rows[0]?.n).toBe(0);
  });
});
