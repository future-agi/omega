// RED specifications only: real shared-file SQLite stores, no server, model, mocks or process-race claims.
// Proposed core API: runs.saveIfOwned(id, { runtime, attempt }, build), like saveIf but with an ownership
// predicate INSIDE core's BEGIN IMMEDIATE transaction. Exact runtime/incarnation, live active/draining
// lease (SQLite clock), and the indexed attempt must match before invoking the synchronous builder.
// Refusal rejects with an ownership error and writes nothing; success retains saveIf's result semantics.
// Reflect keeps the missing API at the frozen base an assertion failure, not an import/collection error.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow, WorkflowRunCreate, WorkflowRunRecord } from "@omega/core";
import type { StudioRunOwner, StudioRunStart } from "../runs/run-index.js";
import { StudioDevStore } from "./dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "./revision-ownership.js";

type RevisionOwner = StudioRunOwner & { readonly runtime: RuntimeIdentity };
type ExpectedOwner = Pick<RevisionOwner, "runtime" | "attempt">;
type SaveIfOwned = (
  id: string,
  expectedOwner: ExpectedOwner,
  build: (current: WorkflowRunRecord | undefined) => WorkflowRunCreate | undefined
) => Promise<WorkflowRunRecord | undefined>;

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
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
async function pair() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-core-save-"));
  dirs.push(dir);
  const location = path.join(dir, "studio.sqlite");
  const first = await StudioDevStore.open({ location });
  stores.push(first);
  const second = await StudioDevStore.open({ location });
  stores.push(second);
  expect(first.ownsCoreRecords).toBe(true);
  expect(second.ownsCoreRecords).toBe(true);
  return { first, second };
}
async function fixture(seedCore = true) {
  const { first, second } = await pair();
  // Seed through the unchanged legacy path BEFORE assigning revision ownership, not via an unfenced bypass.
  if (seedCore) {
    first.index.start(start("run"), legacy);
    await first.runs.save(record("run", "original", "waiting"));
  }
  const a = owner();
  expect(first.revisionOwnership.register(a.runtime, 300_000)).toBe(1);
  expect(first.revisionOwnership.activate(a.runtime, 0, 1)).toBe(1);
  first.revisionOwnership.withAdmission(a.runtime, 1, () => first.index.start(start("run"), a));
  expect(second.index.get("run")?.owner).toEqual(a);
  return { first, second, a };
}
function ownedSave(store: StudioDevStore): SaveIfOwned {
  const method: unknown = Reflect.get(store.runs, "saveIfOwned");
  expect(typeof method, "core runs.saveIfOwned must check ownership inside its own save transaction").toBe("function");
  return (method as SaveIfOwned).bind(store.runs);
}
function coreRow(store: StudioDevStore, id = "run") {
  // Compare every stored column and the exact payload bytes, never parsed/re-serialized JSON.
  // This is row-level atomicity, not unchanged database/WAL files (lease writes legitimately change those).
  return store.sqlite.prepare("SELECT rowid, *, hex(CAST(payload_json AS BLOB)) AS payload_bytes FROM omega_workflow_runs WHERE id = ?").get(id);
}
async function refused(first: StudioDevStore, second: StudioDevStore, expected: ExpectedOwner): Promise<void> {
  // Resolve/assert the API outside rejects so a missing function cannot masquerade as a fenced save.
  const save = ownedSave(first);
  const before = coreRow(second);
  let built = false;
  await expect(save("run", expected, () => {
    built = true;
    return record("run", "must-not-persist");
  })).rejects.toThrow(/ownership/i);
  expect(built, "refused ownership must not invoke the builder").toBe(false);
  expect(coreRow(first)).toEqual(before);
  expect(coreRow(second)).toEqual(before);
}

describe("ownership inside core's shared-file workflow-run save transaction", () => {
  it("RED presence: exposes an owner-conditional save on the core run store", async () => {
    const { first } = await pair();
    ownedSave(first);
  });

  it("RED behavior: refuses another live incarnation with the same runtime and attempt without changing core bytes", async () => {
    const { first, second, a } = await fixture();
    const restarted: RevisionOwner = { ...a, runtime: { ...a.runtime, incarnation: "boot-2" } };
    second.revisionOwnership.register(restarted.runtime, 300_000);
    expect(second.revisionOwnership.activate(restarted.runtime, 1, 1)).toBe(2);
    // Both leases are live; only incarnation differs from the persisted owner (PID/server/attempt match).
    second.revisionOwnership.withAdmission(restarted.runtime, 2, () => undefined);
    expect(second.index.get("run")?.owner).toEqual(a);
    await refused(first, second, restarted);
  });

  it("RED behavior: refuses a revoked lease without changing core bytes", async () => {
    const { first, second, a } = await fixture();
    expect(second.revisionOwnership.revoke(a.runtime, 1)).toBe(2);
    expect(first.index.get("run")?.owner).toEqual(a);
    await refused(first, second, a);
  });

  it("RED behavior: refuses a SQLite-expired lease without changing core bytes", async () => {
    const { first, second, a } = await fixture();
    // Same persisted-expiry seam as slice 2, using SQLite time, not sleeps or a caller-authoritative clock.
    expect(Number(second.sqlite.prepare(`UPDATE studio_runtime_leases
      SET expires_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) - 1 WHERE identity = ?`)
      .run(runtimeKey(a.runtime)).changes)).toBe(1);
    expect(first.sqlite.prepare(`SELECT phase, expires_at <= CAST(unixepoch('subsec') * 1000 AS INTEGER) AS expired
      FROM studio_runtime_leases WHERE identity = ?`).get(runtimeKey(a.runtime))).toEqual({ phase: "active", expired: 1 });
    await refused(first, second, a);
  });

  it("RED behavior: refuses a different attempt under the exact live runtime without changing core bytes", async () => {
    const { first, second, a } = await fixture();
    first.revisionOwnership.withAttempt("run", a, () => undefined);
    await refused(first, second, { ...a, attempt: "another-attempt" });
  });

  it("RED behavior: refuses a run owned by another revision even when the attempt matches without changing core bytes", async () => {
    const { first, second, a } = await fixture();
    const b: RevisionOwner = { ...a, runtime: { ...a.runtime, revision: 2 } };
    second.revisionOwnership.register(b.runtime, 300_000);
    expect(second.revisionOwnership.activate(b.runtime, 1, 1)).toBe(2);
    second.revisionOwnership.withAdmission(b.runtime, 2, () => second.index.start(start("run"), b));
    expect(first.index.get("run")?.owner).toEqual(b);
    expect(first.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?")
      .get(runtimeKey(a.runtime))?.phase).toBe("draining");
    await refused(first, second, a);
  });

  it("RED behavior: refuses a revoked owner's first core insert and leaves the record absent", async () => {
    const { first, second, a } = await fixture(false);
    expect(coreRow(second)).toBeUndefined();
    expect(second.revisionOwnership.revoke(a.runtime, 1)).toBe(2);
    await refused(first, second, a);
    expect(await second.runs.get("run")).toBeUndefined();
  });

  it("RED behavior: rechecks a lease revoked on B between the owner read and core save on A", async () => {
    const { first, second, a } = await fixture();
    const save = ownedSave(first);
    const before = coreRow(second);
    let built = false;
    // Deterministic read/check -> peer revoke -> save; no await, sleeps or simultaneous-process claim.
    const snapshot = first.index.get("run")!.owner!;
    expect(snapshot).toEqual(a);
    const runtime = snapshot.runtime!;
    first.revisionOwnership.withAttempt("run", { ...snapshot, runtime }, () => undefined);
    expect(second.revisionOwnership.revoke(runtime, 1)).toBe(2);
    const saving = save("run", { attempt: snapshot.attempt, runtime }, () => {
      built = true;
      return record("run", "stale-snapshot");
    });
    await expect(saving).rejects.toThrow(/ownership/i);
    expect(built).toBe(false);
    expect(coreRow(first)).toEqual(before);
    expect(coreRow(second)).toEqual(before);
  });

  it("RED behavior: holds core's write transaction through the builder without borrowing Studio's transaction", async () => {
    const { first, second, a } = await fixture();
    const save = ownedSave(first);
    const before = coreRow(second);
    first.sqlite.exec("PRAGMA busy_timeout = 0");
    second.sqlite.exec("PRAGMA busy_timeout = 0");
    let builds = 0;
    const saved = await save("run", a, (current) => {
      builds++;
      expect(current?.run.output).toBe("original");
      expect(coreRow(second)).toEqual(before);
      // A separate Studio read transaction must still be possible: core owns the write transaction.
      first.sqlite.exec("BEGIN;");
      try { expect(coreRow(first)).toEqual(before); } finally { first.sqlite.exec("ROLLBACK;"); }
      expect(() => second.revisionOwnership.revoke(a.runtime, 1)).toThrow(/locked|busy/i);
      return record("run", "locked-owner-save");
    });
    expect(builds).toBe(1);
    expect(saved?.run.output).toBe("locked-owner-save");
    expect(await second.runs.get("run")).toEqual(saved);
    // The lock is released after commit, and the failed revoke did not consume the lease sequence.
    expect(second.revisionOwnership.revoke(a.runtime, 1)).toBe(2);
  });

  it("RED behavior: rolls back a throwing core builder and releases the transaction without changing core bytes", async () => {
    const { first, second, a } = await fixture();
    const save = ownedSave(first);
    const before = coreRow(second);
    let builds = 0;
    await expect(save("run", a, (current) => {
      builds++;
      expect(current?.run.output).toBe("original");
      throw new Error("core builder failed");
    })).rejects.toThrow("core builder failed");
    expect(builds).toBe(1);
    expect(coreRow(first)).toEqual(before);
    expect(coreRow(second)).toEqual(before);
    expect(second.revisionOwnership.revoke(a.runtime, 1)).toBe(2);
  });

  it("CONTROL: a live owner's core insert and replacement are visible through the other connection", async () => {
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
    expect(second.index.get("run")?.owner).toEqual(a);
  });

  it("CONTROL: a live draining owner can save its existing attempt after admission moves to another revision", async () => {
    const { first, second, a } = await fixture();
    const b: RevisionOwner = { ...a, runtime: { ...a.runtime, revision: 2, runtimeId: "second-runtime" } };
    second.revisionOwnership.register(b.runtime, 300_000);
    expect(second.revisionOwnership.activate(b.runtime, 1, 1)).toBe(2);
    expect(() => first.revisionOwnership.withAdmission(a.runtime, 1, () => undefined)).toThrow(/ownership/i);
    first.revisionOwnership.withAttempt("run", a, () => undefined);
    const saved = await ownedSave(first)("run", a, () => record("run", "draining-completed"));
    expect(saved?.run.output).toBe("draining-completed");
    expect(await second.runs.get("run")).toEqual(saved);
  });

  it("CONTROL: a legacy single-revision run with no runtime identity keeps ordinary save semantics", async () => {
    const { first, second } = await pair();
    first.index.start(start("legacy"), legacy);
    expect(second.index.get("legacy")?.owner?.runtime).toBeUndefined();
    const inserted = await first.runs.save(record("legacy", "legacy-first", "waiting"));
    expect(await second.runs.get("legacy")).toEqual(inserted);
    const replaced = await first.runs.save(record("legacy", "legacy-replacement"));
    expect(replaced.status).toBe("succeeded");
    expect(replaced.run.output).toBe("legacy-replacement");
    expect(await second.runs.get("legacy")).toEqual(replaced);
    expect(second.sqlite.prepare("SELECT COUNT(*) AS n FROM omega_workflow_runs WHERE id = ?").get("legacy")?.n).toBe(1);
    expect(second.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_runtime_leases").get()?.n).toBe(0);
  });
});
