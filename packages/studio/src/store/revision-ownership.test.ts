// Store-layer specifications only: real SQLite connections, no deployment/server or PID-namespace proof.
// Added after the sealed original RED; these additional cases have NOT RUN before the parent FIX proof.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioRunOwnershipLost, type StudioRunOwner, type StudioRunStart } from "../runs/run-index.js";
import { StudioDevStore } from "./dev-store.js";
import { openReadOnlyStudioSqlite, sqliteTransaction } from "./sqlite.js";

const dirs: string[] = [];
const stores: StudioDevStore[] = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
  for (const store of stores.splice(0).reverse()) store.close();
  for (const cleanup of cleanups.splice(0)) cleanup();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const at = "2026-11-15T00:00:00.000Z";
const workflow: AgentWorkflow = { id: "lease-flow", name: "Lease flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
const runtime = (revision: number, incarnation = `boot-${revision}`) => ({
  deploymentId: "lease-deployment", revision, runtimeId: `runtime-${revision}`, incarnation
});
const owner = (revision: number): StudioRunOwner & { runtime: ReturnType<typeof runtime> } => ({
  pid: process.pid, server: `server-${revision}`, attempt: `attempt-${revision}`, runtime: runtime(revision)
});
const start = (id: string): StudioRunStart => ({
  id, workflowId: workflow.id, traceId: "4bf92f3577b34da6a3ce929d0e0e4736", executionId: id,
  createdAt: at, startedAt: at, workflow, input: { input: "fixture" }, steps: [], checkpoints: []
});
const progress = { steps: [], checkpoints: [], at };
async function location(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-store-"));
  dirs.push(dir);
  return path.join(dir, "studio.sqlite");
}
async function open(file: string, revision = 1): Promise<StudioDevStore> {
  const store = await StudioDevStore.open({ location: file, runEvents: { environment: "preview", revision } });
  stores.push(store);
  return store;
}
async function pair() {
  const file = await location();
  return { file, first: await open(file), second: await open(file, 2) };
}
function expire(store: StudioDevStore): void {
  // Persist an already-expired lease fixture; production has no caller-supplied timestamp parameter.
  store.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0");
}

describe("durable revision lease and admission gates", () => {
  it("persists registration, sequence CAS and revocation across connections and reopen", async () => {
    const { file, first, second } = await pair();
    const identity = runtime(1);
    expect(first.revisionOwnership.register(identity, 60_000)).toBe(1);
    expect(() => second.revisionOwnership.register(identity, 60_000)).toThrow();
    expect(second.revisionOwnership.renew(identity, 1, 60_000)).toBe(2);
    expect(() => first.revisionOwnership.renew(identity, 1, 60_000)).toThrow();
    first.close();
    second.close();
    const reopened = await open(file);
    expect(() => reopened.revisionOwnership.activate(identity, 0, 1)).toThrow();
    expect(reopened.revisionOwnership.revoke(identity, 2)).toBe(3);
    expect(() => reopened.revisionOwnership.renew(identity, 3, 60_000)).toThrow();
    expect(() => reopened.revisionOwnership.revoke(identity, 3)).toThrow();
    expect(() => reopened.revisionOwnership.activate(identity, 0, 3)).toThrow();
    expect(() => reopened.revisionOwnership.register(identity, 60_000)).toThrow();
    expect(reopened.revisionOwnership.register(runtime(1, "fresh-boot"), 60_000)).toBe(1);
  });

  it("uses a SQLite clock and refuses invalid identities, sequences and lease bounds", async () => {
    const { first } = await pair();
    for (const identity of [runtime(NaN), runtime(Infinity), runtime(0), { ...runtime(1), incarnation: "" },
      { ...runtime(1), runtimeId: "x".repeat(257) }]) {
      expect(() => first.revisionOwnership.register(identity, 60_000)).toThrow();
    }
    for (const duration of [NaN, Infinity, 0, -1, 999, 300_001, 1_000.5]) {
      expect(() => first.revisionOwnership.register(runtime(1), duration)).toThrow();
    }
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_runtime_leases").get()?.n).toBe(0);
    const clock = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      first.revisionOwnership.register(runtime(1), 60_000);
      const row = first.sqlite.prepare("SELECT expires_at - CAST(unixepoch('subsec') * 1000 AS INTEGER) AS remaining FROM studio_runtime_leases").get()!;
      expect(Number(row.remaining)).toBeGreaterThan(50_000);
      expect(Number(row.remaining)).toBeLessThanOrEqual(60_000);
    } finally { clock.mockRestore(); }
    for (const sequence of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER]) {
      expect(() => first.revisionOwnership.renew(runtime(1), sequence, 60_000)).toThrow();
      expect(() => first.revisionOwnership.activate(runtime(1), sequence, 1)).toThrow();
    }
  });

  it("CASes generations through A to B to A while old live attempts finish with their notices", async () => {
    const { first, second } = await pair();
    const a = owner(1);
    const b = owner(2);
    first.revisionOwnership.register(a.runtime, 60_000);
    second.revisionOwnership.register(b.runtime, 60_000);
    expect(first.revisionOwnership.activate(a.runtime, 0, 1)).toBe(1);
    first.revisionOwnership.withAdmission(a.runtime, 1, () => first.index.start(start("old"), a));
    expect(second.revisionOwnership.activate(b.runtime, 1, 1)).toBe(2);
    expect(() => first.revisionOwnership.activate(a.runtime, 1, 1)).toThrow();
    const denied = vi.fn();
    expect(() => first.revisionOwnership.withAdmission(a.runtime, 1, denied)).toThrow();
    expect(() => second.revisionOwnership.withAdmission(b.runtime, 1, denied)).toThrow();
    expect(denied).not.toHaveBeenCalled();
    second.revisionOwnership.withAdmission(b.runtime, 2, () => second.index.start(start("new"), b));
    first.revisionOwnership.withAttempt("old", a, () => {
      expect(first.events.append("old", a.attempt, { kind: "old.completed" })).toBe(1);
      first.index.settle("old", a, "succeeded", progress);
    });
    expect(second.index.get("old")?.status).toBe("succeeded");
    expect(second.notices.forRun("old")).toHaveLength(1);
    expect(JSON.parse(second.notices.forRun("old")[0]!.body).run.revision).toBe(1);
    expect(first.revisionOwnership.activate(a.runtime, 2, 1)).toBe(3);
    expect(() => second.revisionOwnership.withAdmission(b.runtime, 2, denied)).toThrow();
    second.revisionOwnership.withAttempt("new", b, () => second.index.settle("new", b, "succeeded", progress));
    expect(first.index.get("new")?.status).toBe("succeeded");
    expect(first.notices.forRun("new")).toHaveLength(1);
    expect(JSON.parse(first.notices.forRun("new")[0]!.body).run.revision).toBe(2);
  });

  it("rejects stale identity, incarnation and attempt even when the PID and token match", async () => {
    const { first, second } = await pair();
    const a = owner(1);
    first.revisionOwnership.register(a.runtime, 60_000);
    first.revisionOwnership.activate(a.runtime, 0, 1);
    first.revisionOwnership.withAdmission(a.runtime, 1, () => first.index.start(start("run"), a));
    second.revisionOwnership.register(runtime(2), 60_000);
    second.revisionOwnership.activate(runtime(2), 1, 1);
    for (const forged of [
      { ...a, runtime: runtime(2) },
      { ...a, runtime: { ...a.runtime, incarnation: "another-boot" } },
      { ...a, runtime: { ...a.runtime, deploymentId: "another-deployment" } },
      { ...a, runtime: { ...a.runtime, revision: 2 } },
      { ...a, runtime: { ...a.runtime, runtimeId: "another-runtime" } },
      { ...a, attempt: "another-attempt" },
      { pid: a.pid, server: a.server, attempt: a.attempt }
    ]) {
      const write = vi.fn();
      expect(() => second.revisionOwnership.withAttempt("run", forged, write)).toThrow();
      expect(write).not.toHaveBeenCalled();
      expect(() => second.index.checkpoint("run", forged, progress)).toThrow(StudioRunOwnershipLost);
      expect(() => second.index.attach("run", forged, { executionId: "wrong" })).toThrow(StudioRunOwnershipLost);
      expect(() => second.index.release("run", forged, "interrupted")).toThrow(StudioRunOwnershipLost);
      expect(() => second.index.settle("run", forged, "failed", progress)).toThrow(StudioRunOwnershipLost);
    }
    expect(first.index.get("run")?.owner).toEqual(a);
    expect(first.notices.forRun("run")).toEqual([]);
    // Token-only legacy recovery/cancellation cannot recover a revision-aware owner by PID.
    expect(second.index.cancelOwned("run", a.attempt, at)).toBe(false);
    expect(second.index.interrupt("run", a.attempt, at)).toBe(false);
    expect(second.index.endGone("run", a.attempt, at)).toBeUndefined();
    expect(first.index.get("run")?.status).toBe("running");
  });

  it("refuses expired leases without resurrection and revokes only the selected incarnation", async () => {
    const { first, second } = await pair();
    const a = owner(1);
    first.revisionOwnership.register(a.runtime, 60_000);
    first.revisionOwnership.activate(a.runtime, 0, 1);
    first.revisionOwnership.withAdmission(a.runtime, 1, () => first.index.start(start("run"), a));
    expire(first);
    const write = vi.fn();
    expect(() => second.revisionOwnership.withAdmission(a.runtime, 1, write)).toThrow();
    expect(() => second.revisionOwnership.withAttempt("run", a, write)).toThrow();
    expect(() => second.revisionOwnership.renew(a.runtime, 1, 60_000)).toThrow();
    expect(() => second.revisionOwnership.register(a.runtime, 60_000)).toThrow();
    expect(() => second.revisionOwnership.activate(a.runtime, 1, 1)).toThrow();
    expect(second.revisionOwnership.revoke(a.runtime, 1)).toBe(2);
    const b = owner(2);
    second.revisionOwnership.register(b.runtime, 60_000);
    expect(second.revisionOwnership.activate(b.runtime, 1, 1)).toBe(2);
    second.revisionOwnership.withAdmission(b.runtime, 2, () => second.index.start(start("live"), b));
    second.revisionOwnership.withAttempt("live", b, () => second.index.checkpoint("live", b, progress));
    expect(write).not.toHaveBeenCalled();
  });

  it("holds the write lock throughout authority checks and callback, and rolls back callback failure", async () => {
    const { first, second } = await pair();
    const a = owner(1);
    first.revisionOwnership.register(a.runtime, 60_000);
    first.revisionOwnership.activate(a.runtime, 0, 1);
    second.sqlite.exec("PRAGMA busy_timeout = 0");
    expect(() => first.revisionOwnership.withAdmission(a.runtime, 1, () => {
      first.index.start(start("rolled-back"), a);
      expect(second.index.get("rolled-back")).toBeUndefined();
      expect(() => second.revisionOwnership.revoke(a.runtime, 1)).toThrow(/locked|busy/i);
      throw new Error("callback failure");
    })).toThrow("callback failure");
    expect(second.index.get("rolled-back")).toBeUndefined();
    first.revisionOwnership.withAdmission(a.runtime, 1, () => first.index.start(start("run"), a));
    expect(() => first.revisionOwnership.withAttempt("run", a, () => {
      first.events.append("run", a.attempt, { kind: "rolled-back" });
      first.index.settle("run", a, "succeeded", progress);
      expect(() => second.revisionOwnership.revoke(a.runtime, 1)).toThrow(/locked|busy/i);
      throw new Error("attempt failure");
    })).toThrow("attempt failure");
    expect(second.events.list("run")).toEqual([]);
    expect(second.notices.forRun("run")).toEqual([]);
    expect(second.index.get("run")?.status).toBe("running");
  });

  it("rejects native async callbacks before invoking and rolls back returned thenables", async () => {
    const { first, second } = await pair();
    const a = owner(1);
    first.revisionOwnership.register(a.runtime, 60_000);
    first.revisionOwnership.activate(a.runtime, 0, 1);
    let invoked = false;
    expect(() => first.revisionOwnership.withAdmission(a.runtime, 1, async () => {
      invoked = true;
      first.index.start(start("async"), a);
    })).toThrow(/synchronous/i);
    expect(invoked).toBe(false);
    expect(() => first.revisionOwnership.withAdmission(a.runtime, 1, () => {
      first.index.start(start("thenable"), a);
      return { then() { throw new Error("must not consume thenable"); } };
    })).toThrow(/synchronous/i);
    expect(second.index.get("async")).toBeUndefined();
    expect(second.index.get("thenable")).toBeUndefined();
    first.revisionOwnership.withAdmission(a.runtime, 1, () => first.index.start(start("run"), a));
    expect(() => first.revisionOwnership.withAttempt("run", a, () => {
      first.index.settle("run", a, "succeeded", progress);
      return Promise.resolve();
    })).toThrow(/synchronous/i);
    expect(second.index.get("run")?.status).toBe("running");
    expect(second.notices.forRun("run")).toEqual([]);
  });

  it("fails closed for nested gate entry without committing or rolling back the caller transaction", async () => {
    const { first, second } = await pair();
    const a = owner(1);
    first.revisionOwnership.register(a.runtime, 60_000);
    first.revisionOwnership.activate(a.runtime, 0, 1);
    const nested = vi.fn();
    expect(() => sqliteTransaction(first.sqlite, () => {
      first.index.start(start("outer"), undefined);
      expect(() => first.revisionOwnership.withAdmission(a.runtime, 1, nested)).toThrow();
      expect(first.index.get("outer")).toBeDefined();
      expect(second.index.get("outer")).toBeUndefined();
      throw new Error("outer rollback");
    })).toThrow("outer rollback");
    expect(nested).not.toHaveBeenCalled();
    expect(second.index.get("outer")).toBeUndefined();
  });

  it("does not authorize prepared runtimes before generation activation", async () => {
    const { first } = await pair();
    const a = owner(1);
    first.revisionOwnership.register(a.runtime, 60_000);
    first.index.start(start("run"), a);
    const write = vi.fn();
    expect(() => first.revisionOwnership.withAdmission(a.runtime, 1, write)).toThrow();
    expect(() => first.revisionOwnership.withAttempt("run", a, write)).toThrow();
    expect(write).not.toHaveBeenCalled();
    expect(first.revisionOwnership.activate(a.runtime, 0, 1)).toBe(1);
    first.revisionOwnership.withAttempt("run", a, write);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("round-trips claim identity and clears it when a later legacy attempt takes ownership", async () => {
    const { first, second } = await pair();
    const a = owner(1);
    first.index.start({ ...start("run"), status: "paused" }, undefined);
    // Claim requires an existing checkpoint, as before; this fixture sets that low-level CAS input.
    first.sqlite.prepare("UPDATE studio_runs SET last_checkpoint_id = 'c0' WHERE id = 'run'").run();
    expect(first.index.claim("run", a, { from: ["paused"], lastCheckpointId: "c0", at })).toBe(true);
    expect(second.index.get("run")?.owner).toEqual(a);
    first.index.release("run", a, "paused");
    const legacy: StudioRunOwner = { pid: process.pid, server: "legacy", attempt: "legacy-attempt" };
    expect(second.index.claim("run", legacy, { from: ["paused"], lastCheckpointId: "c0", at })).toBe(true);
    expect(first.index.get("run")?.owner).toEqual(legacy);
    second.index.checkpoint("run", legacy, progress);
  });
});

describe("read-only candidate store", () => {
  it("reads an existing compatible store without core opening, schema changes or a mutation surface", async () => {
    const { file, first } = await pair();
    first.index.start(start("untouched"), owner(1));
    const before = first.sqlite.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    const files = await readdir(path.dirname(file));
    const mode = statSync(file).mode;
    const candidate = await StudioDevStore.openCandidate({ location: file });
    try {
      expect(candidate.getRun("untouched")?.owner).toEqual(owner(1));
      expect(Object.keys(candidate).sort()).toEqual(["close", "getRun"]);
      expect(first.index.get("untouched")?.status).toBe("running");
      expect(first.notices.forRun("untouched")).toEqual([]);
      expect(first.sqlite.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()).toEqual(before);
      expect(await readdir(path.dirname(file))).toEqual(files);
      expect(statSync(file).mode).toBe(mode);
    } finally { candidate.close(); }
    const readonly = await openReadOnlyStudioSqlite(file);
    try {
      expect(() => readonly.exec("CREATE TABLE candidate_write (id TEXT)")).toThrow();
      expect(() => readonly.prepare("UPDATE studio_runs SET status = 'failed'").run()).toThrow();
    } finally { readonly.close(); }
  });

  it("rejects incompatible live-WAL versions and missing ownership tables without repair", async () => {
    const { file, first } = await pair();
    first.sqlite.prepare("UPDATE studio_meta SET value = '999' WHERE key = 'schema_version'").run();
    const files = await readdir(path.dirname(file));
    const schema = first.sqlite.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    await expect(StudioDevStore.openCandidate({ location: file })).rejects.toThrow(/schema/i);
    expect(first.sqlite.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("999");
    expect(first.sqlite.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all()).toEqual(schema);
    first.sqlite.prepare("UPDATE studio_meta SET value = '1' WHERE key = 'schema_version'").run();
    first.sqlite.exec("DROP TABLE studio_runtime_leases");
    await expect(StudioDevStore.openCandidate({ location: file })).rejects.toThrow();
    expect(first.sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'studio_runtime_leases'").get()).toBeUndefined();
    expect(await readdir(path.dirname(file))).toEqual(files);
  });

  it("fails closed on a cold store rather than creating WAL sidecars", async () => {
    const { file, first, second } = await pair();
    first.close();
    second.close();
    const files = await readdir(path.dirname(file));
    expect(existsSync(`${file}-wal`)).toBe(false);
    expect(existsSync(`${file}-shm`)).toBe(false);
    await expect(StudioDevStore.openCandidate({ location: file })).rejects.toThrow();
    expect(await readdir(path.dirname(file))).toEqual(files);
  });

  it("rejects missing files and incompatible schemas without creating, migrating or chmodding them", async () => {
    const file = await location();
    const missing = path.join(path.dirname(file), "missing", "studio.sqlite");
    await expect(StudioDevStore.openCandidate({ location: missing })).rejects.toThrow();
    expect(existsSync(path.dirname(missing))).toBe(false);
    const incompatible = new DatabaseSync(file);
    incompatible.exec("CREATE TABLE studio_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO studio_meta VALUES ('schema_version', '999');");
    incompatible.close();
    const before = statSync(file);
    const files = await readdir(path.dirname(file));
    await expect(StudioDevStore.openCandidate({ location: file })).rejects.toThrow();
    const after = statSync(file);
    expect({ size: after.size, mode: after.mode, mtime: after.mtimeMs }).toEqual({ size: before.size, mode: before.mode, mtime: before.mtimeMs });
    expect(await readdir(path.dirname(file))).toEqual(files);
  });
});

// Row 41 R03: atomic receipt ledger and floor envelope on real SQLite files. New symbols load lazily so each case fails by name.
type OwnershipModule = typeof import("./revision-ownership.js");
const ownership = () => import("./revision-ownership.js") as Promise<OwnershipModule>;
const DEPLOYMENT = "lease-deployment";
const anchorAt = (floor: number, epoch = 4) => ({ deploymentId: DEPLOYMENT, root: "/var/lib/docker", allocation: `volume-${epoch}`, incarnation: `alloc-${epoch}`, epoch, floor });
const keyOf = (identity: ReturnType<typeof runtime>) => JSON.stringify(identity);
const ledgerRows = (store: StudioDevStore) => store.sqlite.prepare(
  "SELECT generation, operation_id, identity, expected_identity, ticket FROM studio_admission_ledger ORDER BY generation").all();
const admissionRow = (store: StudioDevStore) => store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT);
function toPreLedgerStore(store: StudioDevStore): void {
  // Fixture: the same store as written by a pre-ledger build (no ledger tables or ownership version).
  store.sqlite.exec(`DROP TRIGGER IF EXISTS studio_admission_ledger_update; DROP TRIGGER IF EXISTS studio_admission_ledger_delete;
    DROP TRIGGER IF EXISTS studio_admission_ledger_insert; DROP TRIGGER IF EXISTS studio_admission_insert; DROP TRIGGER IF EXISTS studio_admission_update;
    DROP TABLE IF EXISTS studio_admission_ledger; DROP TABLE IF EXISTS studio_admission_floor; DROP TABLE IF EXISTS studio_admission_base;
    DROP TABLE IF EXISTS studio_revision_ownership;
    DROP TABLE IF EXISTS studio_admission_tickets; DROP TABLE IF EXISTS studio_revision_barrier; DROP TABLE IF EXISTS studio_revision_work;
    DROP TABLE IF EXISTS studio_deployment_control; DROP TABLE IF EXISTS studio_stop_cancellations;`);
  // A pre-ledger build has none of the overlap tables, and studio_admission_tickets matches this test's studio_admission_% probe.
}

describe("row41 R03 atomic receipt evidence and floor fence", () => {
  it("Real SQLite transaction persists receipt/parent with admission or neither", async () => {
    const { file, first, second } = await pair();
    const a = runtime(1), b = runtime(2);
    first.revisionOwnership.register(a, 60_000);
    expect(first.revisionOwnership.activate(a, 0, 1, undefined, { operationId: "k-a", expectedOwner: null })).toBe(1);
    second.revisionOwnership.register(b, 60_000);
    // Ledger insert fails (same immutable operation) -> the admission CAS rolls back with it.
    expect(() => second.revisionOwnership.activate(b, 1, 1, undefined, { operationId: "k-a", expectedOwner: a })).toThrow();
    // Admission CAS fails (stale G, wrong expected owner) -> no ledger row.
    expect(() => second.revisionOwnership.activate(b, 0, 1, undefined, { operationId: "k-b", expectedOwner: a })).toThrow();
    expect(() => second.revisionOwnership.activate(b, 1, 1, undefined, { operationId: "k-b", expectedOwner: runtime(9) })).toThrow();
    expect(admissionRow(second)).toEqual({ generation: 1, identity: keyOf(a) });
    expect(ledgerRows(second)).toHaveLength(1);
    expect(second.sqlite.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(keyOf(b))?.phase).toBe("prepared");
    expect(second.revisionOwnership.activate(b, 1, 1, undefined, { operationId: "k-b", expectedOwner: a, binding: "container-b" })).toBe(2);
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      expect(reader.prepare("SELECT generation, operation_id, identity, expected_identity, ticket, binding FROM studio_admission_ledger ORDER BY generation").all()
        .map((row) => ({ ...row }))).toEqual([
        { generation: 1, operation_id: "k-a", identity: keyOf(a), expected_identity: null, ticket: null, binding: null },
        { generation: 2, operation_id: "k-b", identity: keyOf(b), expected_identity: keyOf(a), ticket: null, binding: "container-b" }]);
      expect({ ...reader.prepare("SELECT generation, identity FROM studio_admission").get() }).toEqual({ generation: 2, identity: keyOf(b) });
    } finally { reader.close(); }
    expect(() => first.sqlite.prepare("UPDATE studio_admission_ledger SET identity = 'forged'").run()).toThrow(/append-only/);
    expect(() => first.sqlite.prepare("DELETE FROM studio_admission_ledger").run()).toThrow(/append-only/);
    expect(ledgerRows(first)).toHaveLength(2);
  });

  it("Fresh volume with retained tombstone bootstraps only at carried floor+1; nonempty/mismatched volume rejects", async () => {
    const { first } = await pair();
    const anchor = anchorAt(7), q = runtime(2);
    first.revisionOwnership.installFloor(anchor, "ticket-a");
    first.revisionOwnership.register(q, 60_000);
    const request = { operationId: "k-floor", expectedOwner: null, anchor, ticket: "ticket-a" };
    for (const [generation, election] of [[0, request], [6, request], [7, { ...request, ticket: undefined, anchor: undefined }],
      [7, { ...request, ticket: "ticket-other" }], [7, { ...request, anchor: { ...anchor, epoch: 5 } }], [7, { ...request, expectedOwner: runtime(1) }]] as const) {
      expect(() => first.revisionOwnership.activate(q, generation, 1, undefined, election)).toThrow();
    }
    expect(admissionRow(first)).toBeUndefined();
    expect(first.revisionOwnership.activate(q, 7, 1, undefined, request)).toBe(8);
    expect(ledgerRows(first)).toEqual([{ generation: 8, operation_id: "k-floor", identity: keyOf(q), expected_identity: null, ticket: "ticket-a" }]);
    expect(() => first.revisionOwnership.installFloor({ ...anchor, allocation: "volume-other" }, "ticket-a")).toThrow();
    // A nonempty volume (existing admission for the deployment) cannot take a floor marker.
    const other = await pair();
    other.first.revisionOwnership.register(runtime(1), 60_000);
    other.first.revisionOwnership.activate(runtime(1), 0, 1);
    expect(() => other.first.revisionOwnership.installFloor(anchor, "ticket-a")).toThrow(/initialized/);
    expect(other.first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_admission_floor").get()?.n).toBe(0);
  });

  it("Full R-bound floor envelope exists before initialization; fresh marker+no admission, crash-replay, wrong epoch/foreign initialized store controls", async () => {
    const { readRevisionEvidence } = await ownership();
    const { first, second } = await pair();
    const anchor = anchorAt(7);
    const partial = [...Object.keys(anchor).map((field) => Object.fromEntries(Object.entries(anchor).filter(([key]) => key !== field))),
      { ...anchor, epoch: 0 }, { ...anchor, floor: -1 }, { ...anchor, floor: 1.5 }, { ...anchor, root: "" }, Object.create(anchor)];
    for (const envelope of partial) expect(() => first.revisionOwnership.installFloor(envelope as typeof anchor, "ticket-a")).toThrow();
    expect(() => first.revisionOwnership.installFloor(anchor, "")).toThrow();
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_admission_floor").get()?.n).toBe(0);
    first.revisionOwnership.installFloor(anchor, "ticket-a");
    expect(readRevisionEvidence(second.sqlite, DEPLOYMENT)).toMatchObject({ ownership: "ledger", admission: null, observed: null,
      floor: { floor: 7, ticket: "ticket-a" }, ledger: [] });
    // Crash after install: the exact replay is unchanged; anything else is not a replay.
    second.revisionOwnership.installFloor(anchor, "ticket-a");
    for (const [envelope, ticket] of [[anchor, "ticket-b"], [{ ...anchor, epoch: 5 }, "ticket-a"], [{ ...anchor, floor: 8 }, "ticket-a"]] as const) {
      expect(() => second.revisionOwnership.installFloor(envelope, ticket)).toThrow();
    }
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_admission_floor").get()?.n).toBe(1);
    // Foreign initialized store: observed legacy admission for this deployment refuses initialization.
    const legacy = await pair();
    legacy.first.revisionOwnership.register(runtime(1), 60_000);
    legacy.first.revisionOwnership.activate(runtime(1), 0, 1);
    toPreLedgerStore(legacy.first);
    legacy.first.close();
    legacy.second.close();
    const migrated = await open(legacy.file);
    expect(() => migrated.revisionOwnership.installFloor(anchor, "ticket-a")).toThrow(/initialized/);
  });

  it("dev-store ownership setup/schema-version migration and SQLite transaction rollback retain atomic request/receipt/admission", async () => {
    const { readRevisionEvidence } = await ownership();
    const file = await location();
    const legacy = await open(file);
    const a = runtime(1), b = runtime(2), c = runtime(3);
    legacy.revisionOwnership.register(a, 60_000);
    legacy.revisionOwnership.activate(a, 0, 1);
    legacy.revisionOwnership.register(b, 60_000);
    legacy.revisionOwnership.activate(b, 1, 1);
    toPreLedgerStore(legacy);
    // A failing setup (unsupported Studio schema) rolls back every ownership migration step with it.
    legacy.sqlite.prepare("UPDATE studio_meta SET value = '999' WHERE key = 'schema_version'").run();
    legacy.close();
    await expect(StudioDevStore.open({ location: file })).rejects.toThrow(/schema/);
    const raw = new DatabaseSync(file);
    try {
      expect(raw.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'studio_admission_%'").all()).toEqual([]);
      expect(raw.prepare("SELECT name FROM sqlite_schema WHERE name = 'studio_revision_ownership'").get()).toBeUndefined();
      raw.prepare("UPDATE studio_meta SET value = '1' WHERE key = 'schema_version'").run();
    } finally { raw.close(); }
    const migrated = await open(file);
    expect(migrated.sqlite.prepare("SELECT value FROM studio_meta WHERE key = 'schema_version'").get()?.value).toBe("1");
    expect(migrated.sqlite.prepare("SELECT version FROM studio_revision_ownership").all()).toEqual([{ version: "2" }]);
    expect(migrated.sqlite.prepare("SELECT key FROM studio_meta ORDER BY key").all()).toEqual([{ key: "schema_version" }]);
    expect(readRevisionEvidence(migrated.sqlite, DEPLOYMENT)).toMatchObject({ ownership: "ledger", admission: { generation: 2, owner: keyOf(b) },
      observed: { generation: 2, owner: keyOf(b) }, ledger: [] });
    migrated.revisionOwnership.register(c, 60_000);
    expect(() => sqliteTransaction(migrated.sqlite, () => {
      migrated.index.start(start("caller-write"), undefined);
      expect(() => migrated.revisionOwnership.activate(c, 2, 1, undefined, { operationId: "k-c", expectedOwner: b })).toThrow();
      throw new Error("caller rollback");
    })).toThrow("caller rollback");
    expect(() => migrated.revisionOwnership.activate(c, 2, 1, undefined, { operationId: "k-c", expectedOwner: a })).toThrow();
    expect(admissionRow(migrated)).toEqual({ generation: 2, identity: keyOf(b) });
    expect(ledgerRows(migrated)).toEqual([]);
    expect(migrated.revisionOwnership.activate(c, 2, 1, undefined, { operationId: "k-c", expectedOwner: b })).toBe(3);
    expect(ledgerRows(migrated)).toEqual([{ generation: 3, operation_id: "k-c", identity: keyOf(c), expected_identity: keyOf(b), ticket: null }]);
    // An unledgered admission jump (a pre-ledger writer) is refused at the store, and never built upon.
    expect(() => migrated.sqlite.prepare("UPDATE studio_admission SET generation = 4, identity = ? WHERE deployment_id = ?").run(keyOf(a), DEPLOYMENT)).toThrow(/unledgered/);
    // A raw writer that drops the store guard still gets an unexplained jump nobody builds upon (setup restores the guard).
    migrated.sqlite.exec("DROP TRIGGER studio_admission_update;");
    migrated.sqlite.prepare("UPDATE studio_admission SET generation = 4, identity = ? WHERE deployment_id = ?").run(keyOf(a), DEPLOYMENT);
    const d = runtime(4);
    migrated.revisionOwnership.register(d, 60_000);
    expect(() => migrated.revisionOwnership.activate(d, 4, 1)).toThrow();
    expect(ledgerRows(migrated)).toHaveLength(1);
    migrated.sqlite.prepare("UPDATE studio_admission SET generation = 3, identity = ? WHERE deployment_id = ?").run(keyOf(c), DEPLOYMENT);
    migrated.close();
    const reopened = await open(file);
    expect(reopened.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_admission_base").get()?.n).toBe(1);
    reopened.sqlite.prepare("UPDATE studio_revision_ownership SET version = '3'").run();
    reopened.close();
    await expect(StudioDevStore.open({ location: file })).rejects.toThrow(/ownership schema/);
  });

  it("FLOOR-DEATH/KEEP/COMMIT for floor0 and7: atomic A+ticket init, absent-admission exact old->new ticket CAS incl crash on either side, exact election schema transaction/ledger, stale target and competing ticket negative cases.", async () => {
    const { readRevisionEvidence } = await ownership();
    for (const floor of [0, 7]) {
      const anchor = anchorAt(floor), a = runtime(1, `a-${floor}`), b = runtime(1, `b-${floor}`);
      const elect = (identity: typeof a, ticket: string, operationId: string) => ({ operationId, expectedOwner: null, anchor, ticket });
      // FLOOR-DEATH: A dies before election; D replaces its ticket under absent admission.
      const death = await pair();
      death.first.revisionOwnership.installFloor(anchor, "ticket-a");
      expect(readRevisionEvidence(death.second.sqlite, DEPLOYMENT).floor).toMatchObject({ floor, ticket: "ticket-a" });
      death.first.revisionOwnership.installFloor(anchor, "ticket-a"); // crash before the ticket CAS: install replay only
      expect(() => death.first.revisionOwnership.replaceTicket({ ...anchor, epoch: 5 }, "ticket-a", "ticket-b")).toThrow();
      death.second.revisionOwnership.replaceTicket(anchor, "ticket-a", "ticket-b");
      death.first.revisionOwnership.replaceTicket(anchor, "ticket-a", "ticket-b"); // crash after the CAS: exact replay
      expect(() => death.first.revisionOwnership.replaceTicket(anchor, "ticket-a", "ticket-c")).toThrow(); // unrelated third ticket
      expect(() => death.first.revisionOwnership.installFloor(anchor, "ticket-a")).toThrow();
      // FLOOR-KEEP: the retained store records the actual installed ticket, not the host's last desired write.
      expect(readRevisionEvidence(death.second.sqlite, DEPLOYMENT)).toMatchObject({ admission: null, floor: { floor, ticket: "ticket-b" }, ledger: [] });
      death.first.revisionOwnership.register(a, 60_000);
      death.second.revisionOwnership.register(b, 60_000);
      expect(() => death.first.revisionOwnership.activate(a, floor, 1, undefined, elect(a, "ticket-a", "k-a"))).toThrow(); // late A
      expect(() => death.second.revisionOwnership.activate(b, floor, 2, undefined, elect(b, "ticket-b", "k-b"))).toThrow(); // rollback
      expect(readRevisionEvidence(death.first.sqlite, DEPLOYMENT)).toMatchObject({ admission: null, floor: { ticket: "ticket-b" }, ledger: [] });
      expect(death.second.revisionOwnership.activate(b, floor, 1, undefined, elect(b, "ticket-b", "k-b"))).toBe(floor + 1);
      expect(ledgerRows(death.first)).toEqual([{ generation: floor + 1, operation_id: "k-b", identity: keyOf(b), expected_identity: null, ticket: "ticket-b" }]);
      expect(() => death.first.revisionOwnership.replaceTicket(anchor, "ticket-b", "ticket-c")).toThrow();
      // FLOOR-COMMIT: A actually commits and loses its reply; the absent-ticket CAS and B's election reject.
      const commit = await pair();
      commit.first.revisionOwnership.installFloor(anchor, "ticket-a");
      commit.first.revisionOwnership.register(a, 60_000);
      commit.second.revisionOwnership.register(b, 60_000);
      expect(commit.first.revisionOwnership.activate(a, floor, 1, undefined, elect(a, "ticket-a", "k-a"))).toBe(floor + 1);
      expect(() => commit.second.revisionOwnership.replaceTicket(anchor, "ticket-a", "ticket-b")).toThrow();
      expect(() => commit.second.revisionOwnership.activate(b, floor, 1, undefined, elect(b, "ticket-a", "k-b"))).toThrow();
      const evidence = readRevisionEvidence(commit.second.sqlite, DEPLOYMENT);
      expect(evidence.ledger).toEqual([{ generation: floor + 1, operationId: "k-a", owner: keyOf(a), expectedOwner: null, ticket: "ticket-a", binding: null }]);
      // Forward recovery from the recovered result uses the normal owner/G, never the initial floor or a ticket.
      expect(() => commit.second.revisionOwnership.activate(b, floor + 1, 1, undefined, { operationId: "k-b", expectedOwner: a, anchor, ticket: "ticket-a" })).toThrow();
      expect(commit.second.revisionOwnership.activate(b, floor + 1, 1, undefined, { operationId: "k-b", expectedOwner: a })).toBe(floor + 2);
      expect(ledgerRows(commit.first).map((row) => row.generation)).toEqual([floor + 1, floor + 2]);
    }
  });
});

// Row 41 R03b: lens #4220 repairs. Real SQLite files; the pre-R03 writer below is the base build's exact admission SQL.
function baseActivate(file: string, identity: ReturnType<typeof runtime>, generation: number): void {
  const old = new DatabaseSync(file, { timeout: 5_000 });
  try {
    const key = keyOf(identity);
    old.exec("BEGIN IMMEDIATE;");
    try {
      old.prepare("INSERT INTO studio_runtime_leases VALUES (?, ?, 1, CAST(unixepoch('subsec') * 1000 AS INTEGER) + 60000, 'prepared')").run(key, identity.deploymentId);
      const inserted = Number(old.prepare(`INSERT INTO studio_admission SELECT ?, 1, ? WHERE ? = 0
        ON CONFLICT(deployment_id) DO NOTHING`).run(identity.deploymentId, key, generation).changes);
      if (inserted !== 1 && Number(old.prepare("UPDATE studio_admission SET generation = generation + 1, identity = ? WHERE deployment_id = ? AND generation = ?")
        .run(key, identity.deploymentId, generation).changes) !== 1) throw new Error("Revision ownership lost");
      old.exec("COMMIT;");
    } catch (error) { old.exec("ROLLBACK;"); throw error; }
  } finally { old.close(); }
}

describe("row41 R03b store-level repairs", () => {
  it("Pre-R03 admission SQL on a migrated store is refused at the store, and R03 activate then still works", async () => {
    const { file, first } = await pair();
    const a = runtime(1), b = runtime(2), c = runtime(3);
    first.revisionOwnership.register(a, 60_000);
    expect(first.revisionOwnership.activate(a, 0, 1, undefined, { operationId: "k-a", expectedOwner: null })).toBe(1);
    expect(() => baseActivate(file, b, 1)).toThrow();
    expect(() => baseActivate(file, b, 0)).toThrow();
    const fresh = await location();
    await open(fresh);
    expect(() => baseActivate(fresh, b, 0)).toThrow(); // also a cold bootstrap by an old writer
    expect(admissionRow(first)).toEqual({ generation: 1, identity: keyOf(a) });
    expect(first.revisionOwnership.activeRuntime(DEPLOYMENT, 1)).toEqual(a);
    first.revisionOwnership.register(c, 60_000);
    expect(first.revisionOwnership.activate(c, 1, 1, undefined, { operationId: "k-c", expectedOwner: a })).toBe(2);
    expect(ledgerRows(first).map((row) => row.operation_id)).toEqual(["k-a", "k-c"]);
  });

  it("Bootstrap election refuses a deployment with observed base or ledger history but no admission row", async () => {
    const legacy = await pair();
    legacy.first.revisionOwnership.register(runtime(1), 60_000);
    legacy.first.revisionOwnership.activate(runtime(1), 0, 1);
    toPreLedgerStore(legacy.first);
    legacy.first.close();
    legacy.second.close();
    const migrated = await open(legacy.file);
    migrated.sqlite.prepare("DELETE FROM studio_admission").run(); // fixture: admission lost, base row retained
    migrated.revisionOwnership.register(runtime(2), 60_000);
    expect(() => migrated.revisionOwnership.activate(runtime(2), 0, 1, undefined, { operationId: "z" })).toThrow();
    expect(admissionRow(migrated)).toBeUndefined();
    expect(ledgerRows(migrated)).toEqual([]);
    const ledgered = await pair();
    ledgered.first.revisionOwnership.register(runtime(1), 60_000);
    ledgered.first.revisionOwnership.activate(runtime(1), 0, 1, undefined, { operationId: "k-1" });
    ledgered.first.sqlite.prepare("DELETE FROM studio_admission").run();
    ledgered.first.revisionOwnership.register(runtime(2), 60_000);
    expect(() => ledgered.first.revisionOwnership.activate(runtime(2), 0, 1, undefined, { operationId: "k-2" })).toThrow();
    expect(ledgerRows(ledgered.first)).toHaveLength(1);
    // Control: an untouched deployment still bootstraps at zero.
    const clean = await pair();
    clean.first.revisionOwnership.register(runtime(1), 60_000);
    expect(clean.first.revisionOwnership.activate(runtime(1), 0, 1, undefined, { operationId: "k-1" })).toBe(1);
  });

  it("INSERT OR REPLACE cannot rewrite an existing ledger generation or operation", async () => {
    const { first } = await pair();
    first.revisionOwnership.register(runtime(1), 60_000);
    first.revisionOwnership.activate(runtime(1), 0, 1, undefined, { operationId: "k-1" });
    const before = ledgerRows(first);
    expect(() => first.sqlite.prepare("INSERT OR REPLACE INTO studio_admission_ledger VALUES (?, 1, 'k-forged', 'forged', NULL, NULL, NULL)").run(DEPLOYMENT)).toThrow(/append-only/);
    expect(() => first.sqlite.prepare("INSERT OR REPLACE INTO studio_admission_ledger VALUES (?, 2, 'k-1', 'forged', NULL, NULL, NULL)").run(DEPLOYMENT)).toThrow(/append-only/);
    expect(ledgerRows(first)).toEqual(before);
  });

  it("Live preparation fails as unknown when the read-only open is not honoured, without mutating the source", async () => {
    const { file, first } = await pair();
    first.revisionOwnership.register(runtime(1), 60_000);
    first.revisionOwnership.activate(runtime(1), 0, 1, undefined, { operationId: "k-1" });
    const before = { main: readFileSync(file), wal: readFileSync(`${file}-wal`) };
    // A node:sqlite that ignores readOnly (as Node 22.11 does) must not be trusted as a read-only observer.
    vi.doMock("node:sqlite", async (importOriginal) => {
      const real = await importOriginal<typeof import("node:sqlite")>();
      class IgnoresReadOnly extends real.DatabaseSync {
        constructor(location: string, options?: ConstructorParameters<typeof real.DatabaseSync>[1]) { super(location, { ...options, readOnly: false }); }
      }
      return { ...real, DatabaseSync: IgnoresReadOnly };
    });
    try {
      await expect(StudioDevStore.prepareExistingManaged({ location: file, deploymentId: DEPLOYMENT, mode: "live" })).rejects.toThrow(/read-only/i);
    } finally { vi.doUnmock("node:sqlite"); }
    expect({ main: readFileSync(file), wal: readFileSync(`${file}-wal`) }).toEqual(before);
    // Control: the honoured flag still prepares.
    expect(await StudioDevStore.prepareExistingManaged({ location: file, deploymentId: DEPLOYMENT, mode: "live" })).toMatchObject({ admission: { generation: 1 } });
  });

  it("Closed preparation scratch is a private mkdtemp directory; foreign or unremovable stale entries do not fail it", async () => {
    const { file, first } = await pair();
    first.revisionOwnership.register(runtime(1), 60_000);
    first.revisionOwnership.activate(runtime(1), 0, 1, undefined, { operationId: "k-1" });
    first.close();
    stores.splice(stores.indexOf(first), 1);
    const info = statSync(file);
    const exclusion = { kind: "writer-excluded" as const, volume: { dev: info.dev, ino: info.ino } };
    // Unique stale entries in the shared temp directory, named like a dead preparing process's scratch.
    const dead = 2_147_483_646;
    const foreign = await mkdtemp(path.join(tmpdir(), `omega-managed-prep-${dead}-`));
    const stuck = await mkdtemp(path.join(tmpdir(), `omega-managed-prep-${dead}-`));
    dirs.push(foreign, stuck);
    mkdirSync(path.join(stuck, "inner"));
    writeFileSync(path.join(stuck, "inner", "copy"), "x");
    chmodSync(path.join(stuck, "inner"), 0o500); // unremovable by this user
    cleanups.push(() => chmodSync(path.join(stuck, "inner"), 0o700));
    expect(await StudioDevStore.prepareExistingManaged({ location: file, deploymentId: DEPLOYMENT, mode: "closed", exclusion })).toMatchObject({ admission: { generation: 1 } });
    expect(existsSync(foreign) && existsSync(path.join(stuck, "inner", "copy"))).toBe(true); // never another process's entries
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith(`omega-managed-prep-${process.pid}-`))).toEqual([]); // own scratch removed
  });
});
