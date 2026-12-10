// Deployment stop control on both stores: every exported control function answers the same on the SQLite store file
// (two connections on one file) and on the Postgres run store (two pools on one schema per case), with revision overlap
// on. The Postgres arm runs only when OMEGA_TEST_POSTGRES_URL names a database; without it that arm is reported skipped,
// never green. The URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioProtocolError } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";
import * as sqliteControl from "../store/revision-control.js";
import { runtimeKey } from "../store/revision-ownership.js";
import { reserveRevisionWork } from "../store/revision-work.js";
import { NOW_MS, openPostgresPool, type PostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { migratePostgresRunStore } from "./postgres-schema.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Fn = (...args: any[]) => Promise<any>;
const postgresControl = (await import("./postgres-revision-control.js").catch(() => ({}))) as Record<string, unknown>;
const P = (name: string): Fn => {
  const value = postgresControl[name];
  if (typeof value !== "function") throw new Error(`does not export ${name}`);
  return value as Fn;
};
const S = (name: string): Fn => {
  const value = (sqliteControl as Record<string, unknown>)[name] as (...args: unknown[]) => unknown;
  return (...args) => Promise.resolve().then(() => value(...args));
};

const url = process.env.OMEGA_TEST_POSTGRES_URL;
let cases = 0;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });

/** One store under test: two handles on one storage, runtime(1) elected and leased on it. */
interface Arm {
  readonly first: unknown;
  readonly second: unknown;
  fn(name: string): Fn;
  expireLeases(): Promise<void>;
  acceptWork(runId: string): Promise<void>;
}

async function sqliteArm(): Promise<Arm> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-control-"));
  const stores: StudioDevStore[] = [];
  cleanups.push(async () => {
    for (const store of stores.reverse()) store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location: file, runEvents: { environment: "preview", revision } });
    stores.push(store);
    return store;
  };
  const first = await open(1), second = await open(2);
  first.revisionOwnership.register(runtime(1), 60_000);
  first.revisionOwnership.activate(runtime(1), 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return {
    first: first.sqlite, second: second.sqlite, fn: S,
    expireLeases: async () => { first.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0"); },
    acceptWork: async (runId) => {
      reserveRevisionWork(first.sqlite, { deploymentId: "dep-1", runId, runtime: runtime(1), admittedGeneration: 1, attemptId: "a", request: {}, revisionDigest: "d" });
    }
  };
}

async function postgresArm(): Promise<Arm> {
  const schema = `omega_revision_control_${process.pid}_${String(cases += 1)}`;
  const pools: PostgresPool[] = [];
  cleanups.push(async () => {
    await Promise.all(pools.map((pool) => pool.end().catch(() => undefined)));
    await dropPostgresStudioRunStoreSchema(url!, schema);
  });
  for (let index = 0; index < 2; index += 1) {
    const pool = await openPostgresPool(url!, schema, 4);
    pools.push(pool);
    await migratePostgresRunStore(pool, schema);
  }
  const [first, second] = pools as [PostgresPool, PostgresPool];
  const key = runtimeKey(runtime(1));
  await first.query(`INSERT INTO studio_runtime_leases (identity, deployment_id, sequence, expires_at, phase) VALUES ($1, 'dep-1', 1, ${NOW_MS} + 60000, 'active')`, [key]);
  await first.query("INSERT INTO studio_admission_ledger (deployment_id, generation, identity) VALUES ('dep-1', 1, $1)", [key]);
  await first.query("INSERT INTO studio_admission (deployment_id, generation, identity) VALUES ('dep-1', 1, $1)", [key]);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  return {
    first, second, fn: P,
    expireLeases: async () => { await first.query("UPDATE studio_runtime_leases SET expires_at = 0"); },
    acceptWork: async (runId) => {
      await first.query(`INSERT INTO studio_revision_work (deployment_id, run_id, runtime_identity, admitted_generation, attempt_id, request_json, revision_digest, accepted_at, state)
        VALUES ('dep-1', $1, $2, 1, 'a', '{}', 'd', ${NOW_MS}, 'queued')`, [runId, key]);
    }
  };
}

const write = (expectedVersion: number, mode: string, extra: Record<string, unknown> = {}) => ({ deploymentId: "dep-1", runtime: runtime(1), expectedVersion, mode, actor: "op", ...extra });
const attempt = (runId: string, extra: Record<string, unknown> = {}) => ({ deploymentId: "dep-1", runId, attemptId: `attempt-${runId}`, runtime: runtime(1), ...extra });

function controlCases(name: string, arm: () => Promise<Arm>): void {
  it(`readDeploymentControl reads nothing before the first write, then the written row (${name})`, async () => {
    const { first, second, fn } = await arm();
    const readDeploymentControl = fn("readDeploymentControl"), writeDeploymentControl = fn("writeDeploymentControl");
    expect(await readDeploymentControl(second, "dep-1")).toBeUndefined();
    await writeDeploymentControl(first, write(0, "stopped", { reason: "maintenance" }));
    const row = await readDeploymentControl(second, "dep-1");
    expect(row).toMatchObject({ version: 1, mode: "stopped", actor: "op", reason: "maintenance" });
    expect(typeof row.changedAt).toBe("number");
    expect(row.changedAt).toBeGreaterThan(Date.now() - 60_000);
    await writeDeploymentControl(first, write(1, "running"));
    expect(await readDeploymentControl(second, "dep-1")).toMatchObject({ version: 2, mode: "running", reason: null });
    await expect(readDeploymentControl(second, "")).rejects.toThrow("Invalid deployment control");
  });

  it(`assertDeploymentRunning refuses new work only while the deployment is stopped (${name})`, async () => {
    const { first, second, fn } = await arm();
    const assertDeploymentRunning = fn("assertDeploymentRunning"), writeDeploymentControl = fn("writeDeploymentControl");
    await expect(assertDeploymentRunning(second, "dep-1")).resolves.toBeUndefined();
    await writeDeploymentControl(first, write(0, "emergency"));
    const refused = await assertDeploymentRunning(second, "dep-1").then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(StudioProtocolError);
    expect(refused).toMatchObject({ code: "deployment_stopped", message: "This deployment is stopped; new work is refused until it is resumed" });
    await writeDeploymentControl(first, write(1, "running"));
    await expect(assertDeploymentRunning(second, "dep-1")).resolves.toBeUndefined();
  });

  it(`writeDeploymentControl compare-and-sets the mode by version under a live lease (${name})`, async () => {
    const { first, second, fn, expireLeases } = await arm();
    const writeDeploymentControl = fn("writeDeploymentControl");
    expect(await writeDeploymentControl(first, write(0, "stopped"))).toEqual({ written: true, version: 1 });
    expect(await writeDeploymentControl(second, write(0, "running"))).toEqual({ written: false, reason: "version", version: 1 });
    expect(await writeDeploymentControl(second, write(1, "running"))).toEqual({ written: true, version: 2 });
    await expect(writeDeploymentControl(first, write(2, "paused"))).rejects.toThrow("Invalid deployment control");
    await expect(writeDeploymentControl(first, write(-1, "stopped"))).rejects.toThrow("Invalid deployment control");
    await expect(writeDeploymentControl(first, write(2, "stopped", { reason: "bad\nreason" }))).rejects.toThrow("Invalid deployment control");
    await expect(writeDeploymentControl(first, write(2, "stopped", { runtime: runtime(2) }))).rejects.toThrow("Revision ownership lost");
    await expireLeases();
    await expect(writeDeploymentControl(first, write(2, "stopped"))).rejects.toThrow("Revision ownership lost");
    expect(await fn("readDeploymentControl")(first, "dep-1")).toMatchObject({ version: 2, mode: "running" });
  });

  it(`enrollStopCancellation records one obligation per attempt and keeps the first receipt (${name})`, async () => {
    const { first, second, fn, expireLeases } = await arm();
    const enrollStopCancellation = fn("enrollStopCancellation");
    expect(await enrollStopCancellation(first, attempt("run-1", { receiptId: "receipt-1" }))).toEqual({ enrolled: true, receiptId: "receipt-1", state: "pending" });
    expect(await enrollStopCancellation(second, attempt("run-1", { receiptId: "receipt-2" }))).toEqual({ enrolled: false, receiptId: "receipt-1", state: "pending" });
    await expect(enrollStopCancellation(first, attempt("run-2", { receiptId: "receipt-3", runtime: runtime(2) }))).rejects.toThrow("Revision ownership lost");
    await expect(enrollStopCancellation(first, attempt("run-2", { receiptId: "" }))).rejects.toThrow("Invalid deployment control");
    await expireLeases();
    await expect(enrollStopCancellation(first, attempt("run-2", { receiptId: "receipt-4" }))).rejects.toThrow("Revision ownership lost");
    expect(await fn("pendingStopCancellations")(second, "dep-1")).toEqual([{ deploymentId: "dep-1", runId: "run-1", attemptId: "attempt-run-1", receiptId: "receipt-1" }]);
  });

  it(`settleStopCancellation settles a pending obligation exactly once (${name})`, async () => {
    const { first, second, fn, expireLeases } = await arm();
    const enrollStopCancellation = fn("enrollStopCancellation"), settleStopCancellation = fn("settleStopCancellation");
    await enrollStopCancellation(first, attempt("run-1", { receiptId: "receipt-1" }));
    expect(await settleStopCancellation(second, attempt("run-1"))).toBe(true);
    expect(await settleStopCancellation(first, attempt("run-1"))).toBe(false);
    expect(await settleStopCancellation(first, attempt("never"))).toBe(false);
    expect(await enrollStopCancellation(first, attempt("run-1", { receiptId: "receipt-9" }))).toEqual({ enrolled: false, receiptId: "receipt-1", state: "settled" });
    await enrollStopCancellation(first, attempt("run-2", { receiptId: "receipt-2" }));
    await expireLeases();
    await expect(settleStopCancellation(first, attempt("run-2"))).rejects.toThrow("Revision ownership lost");
  });

  it(`pendingStopCancellations lists pending obligations in enrollment order (${name})`, async () => {
    const { first, second, fn } = await arm();
    const enrollStopCancellation = fn("enrollStopCancellation"), pendingStopCancellations = fn("pendingStopCancellations");
    expect(await pendingStopCancellations(second, "dep-1")).toEqual([]);
    for (const runId of ["run-c", "run-a", "run-b"]) await enrollStopCancellation(first, attempt(runId, { receiptId: `receipt-${runId}` }));
    await fn("settleStopCancellation")(first, attempt("run-a"));
    expect(await pendingStopCancellations(second, "dep-1")).toEqual([
      { deploymentId: "dep-1", runId: "run-c", attemptId: "attempt-run-c", receiptId: "receipt-run-c" },
      { deploymentId: "dep-1", runId: "run-b", attemptId: "attempt-run-b", receiptId: "receipt-run-b" }]);
    await expect(pendingStopCancellations(second, "")).rejects.toThrow("Invalid deployment control");
  });

  it(`importLegacyStop carries a legacy stop in as version 1 only before any control row or accepted work (${name})`, async () => {
    const { first, second, fn } = await arm();
    const importLegacyStop = fn("importLegacyStop"), readDeploymentControl = fn("readDeploymentControl");
    const at = "2026-01-02T03:04:05.678Z";
    expect(await importLegacyStop(first, { deploymentId: "dep-1", runtime: runtime(1), legacy: null })).toEqual({ imported: false, version: 0 });
    await expect(importLegacyStop(first, { deploymentId: "dep-1", runtime: runtime(1), legacy: { by: "op", at: "2026-01-02" } })).rejects.toThrow("Invalid deployment control");
    await expect(importLegacyStop(first, { deploymentId: "dep-1", runtime: runtime(2), legacy: { by: "op", at } })).rejects.toThrow("Revision ownership lost");
    expect(await importLegacyStop(first, { deploymentId: "dep-1", runtime: runtime(1), legacy: { by: "op", reason: "legacy", at } })).toEqual({ imported: true, version: 1 });
    expect(await readDeploymentControl(second, "dep-1")).toEqual({ version: 1, mode: "stopped", actor: "op", reason: "legacy", changedAt: Date.parse(at) });
    expect(await importLegacyStop(second, { deploymentId: "dep-1", runtime: runtime(1), legacy: { by: "other", at } })).toEqual({ imported: false, version: 1 });
    expect(await importLegacyStop(second, { deploymentId: "dep-1", runtime: runtime(1), legacy: null })).toEqual({ imported: false, version: 1 });
    const fresh = await arm();
    await fresh.acceptWork("run-1");
    await expect(fresh.fn("importLegacyStop")(fresh.first, { deploymentId: "dep-1", runtime: runtime(1), legacy: { by: "op", at } })).rejects.toThrow("Revision overlap already eligible");
    expect(await fresh.fn("readDeploymentControl")(fresh.second, "dep-1")).toBeUndefined();
  });
}

describe("deployment stop control on the SQLite store", () => {
  controlCases("sqlite", sqliteArm);
});

describe.skipIf(url === undefined || url === "")("deployment stop control on Postgres (OMEGA_TEST_POSTGRES_URL)", () => {
  controlCases("postgres", postgresArm);
});
