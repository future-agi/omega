// The Postgres revision ledger: the same gates as the SQLite ledger, on the schema that holds the runs, and the dev store's choice of ledger.
// Runs only when OMEGA_TEST_POSTGRES_URL names a database; without it the cases are reported skipped, never green. The URL is never printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { StudioDevStore } from "./dev-store.js";
import { openPostgresRevisionLedger } from "./revision-ledger.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio_ledger_test";
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const runtime = (revision: number) => ({ deploymentId: "dep-pg-ledger", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });

describe.skipIf(url === undefined || url === "")("PostgresRevisionLedger (OMEGA_TEST_POSTGRES_URL)", () => {
  beforeEach(async () => {
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    await dropPostgresStudioRunStoreSchema(url!, SCHEMA);
  });

  it("runs the ownership gates, tickets, barrier, control, sidecars and evidence on the run store's schema", async () => {
    const ledger = await openPostgresRevisionLedger(url!, { schema: SCHEMA });
    cleanups.push(() => ledger.close());
    expect(ledger.kind).toBe("postgres");
    await ledger.ownership.register(runtime(1), 60_000);
    expect(await ledger.ownership.activate(runtime(1), 0, 1)).toBe(1);
    expect(await ledger.ownership.activeRuntime("dep-pg-ledger", 1)).toEqual(runtime(1));
    await ledger.ownership.assertCurrentAdmission(runtime(1));
    await expect(ledger.ownership.assertCurrentAdmission(runtime(2))).rejects.toThrow("Revision ownership lost");
    await ledger.ownership.assertAdmission(runtime(1), 1);
    await expect(ledger.ownership.assertAdmission(runtime(1), 2)).rejects.toThrow("Revision ownership lost");
    expect(await ledger.ownership.observe(runtime(1), 1)).toEqual({ currentIdentity: JSON.stringify(runtime(1)), currentAdmissionGeneration: 1 });
    await expect(ledger.ownership.observe(runtime(1), 7)).rejects.toThrow("Revision ownership lost");
    expect(await ledger.ownership.standing(runtime(1), 1)).toBe("current");
    expect(await ledger.ownership.standing(runtime(1), 2)).toBe("superseded");
    expect(await ledger.ownership.renew(runtime(1), 1, 60_000)).toBe(2);

    expect(await ledger.issueAdmissionTicket({ deploymentId: "dep-pg-ledger", requestId: "r1", runtime: runtime(1), bodyTimeoutMs: 30_000 })).toMatchObject({ issued: true, switchGeneration: 1 });
    expect((await ledger.pendingAdmissionTickets("dep-pg-ledger")).map((row) => row.requestId)).toEqual(["r1"]);
    expect(await ledger.closeRevisionBarrier({ deploymentId: "dep-pg-ledger", switchId: "s1", expectedGeneration: 1, oldRuntime: runtime(1) })).toEqual({ closed: true, pendingTickets: 1 });
    expect(await ledger.completeRevisionBarrier({ deploymentId: "dep-pg-ledger", switchId: "s1" })).toEqual({ state: "waiting", pendingTickets: 1 });
    expect(await ledger.settleAdmissionTicket({ deploymentId: "dep-pg-ledger", requestId: "r1", accepted: true })).toBe(true);
    expect(await ledger.completeRevisionBarrier({ deploymentId: "dep-pg-ledger", switchId: "s1" })).toEqual({ state: "ready" });
    expect(await ledger.releaseRevisionBarrier({ deploymentId: "dep-pg-ledger", switchId: "s1" })).toBe(true);

    expect(await ledger.readDeploymentControl("dep-pg-ledger")).toBeUndefined();
    await ledger.assertDeploymentRunning("dep-pg-ledger");
    expect(await ledger.writeDeploymentControl({ deploymentId: "dep-pg-ledger", runtime: runtime(1), expectedVersion: 0, mode: "stopped", actor: "operator" })).toEqual({ written: true, version: 1 });
    await expect(ledger.assertDeploymentRunning("dep-pg-ledger")).rejects.toMatchObject({ code: "deployment_stopped" });
    expect(await ledger.enrollStopCancellation({ deploymentId: "dep-pg-ledger", runtime: runtime(1), runId: "run-1", attemptId: "a1", receiptId: "rc1" })).toMatchObject({ enrolled: true });
    expect((await ledger.pendingStopCancellations("dep-pg-ledger")).map((row) => row.runId)).toEqual(["run-1"]);
    expect(await ledger.settleStopCancellation({ deploymentId: "dep-pg-ledger", runtime: runtime(1), runId: "run-1", attemptId: "a1" })).toBe(true);

    await ledger.declareRevisionSidecars(runtime(1), ["control", "file"]);
    expect(await ledger.revisionOverlapEligibility("dep-pg-ledger", [runtime(1)])).toMatchObject({ eligible: false });
    expect((await ledger.readRevisionDrain("dep-pg-ledger", runtime(1))).complete).toBe(true);
    expect((await ledger.readRevisionEvidence("dep-pg-ledger")).admission).toMatchObject({ generation: 1 });
  });

  it("reports a postgres Core port whose store id is the host, port and database, never the URL", async () => {
    const ledger = await openPostgresRevisionLedger(url!, { schema: SCHEMA });
    cleanups.push(() => ledger.close());
    const parsed = new URL(url!);
    const capability = await ledger.revisionCorePort().capability();
    expect(capability).toMatchObject({ present: true, store: { kind: "postgres" } });
    const { revisionStoreId } = await import("./revision-eligibility.js");
    expect(capability.store?.id).toBe(revisionStoreId({ kind: "postgres", host: parsed.hostname, port: Number(parsed.port || 5432), database: parsed.pathname.slice(1) }));
    expect(JSON.stringify(capability)).not.toContain(parsed.password);
    await ledger.ownership.register(runtime(1), 60_000);
    await ledger.ownership.activate(runtime(1), 0, 1);
    expect(await ledger.revisionCorePort().eligibility("dep-pg-ledger")).toEqual({ eligible: true, generation: 1 });
  });

  it("is the dev store's ledger when the store is opened with a run store, and the SQLite file's otherwise", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ledger-select-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const plain = await StudioDevStore.open({ location: path.join(dir, "plain.sqlite") });
    cleanups.push(() => plain.close());
    expect(plain.revisionLedger.kind).toBe("sqlite");

    const external = await openStudioRunStoreUrl(url!, { schema: SCHEMA });
    const ledger = await openPostgresRevisionLedger(url!, { schema: SCHEMA });
    const store = await StudioDevStore.open({
      location: path.join(dir, "hybrid.sqlite"), runs: external.runs,
      runStore: { index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
        writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, close: () => external.close(), revisionLedger: ledger }
    });
    cleanups.push(() => store.close());
    expect(store.revisionLedger).toBe(ledger);
    expect(store.revisionLedger.kind).toBe("postgres");
  });
});
