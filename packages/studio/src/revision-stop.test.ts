// Shared stop/control storage. Two real SQLite connections on one file, with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "./store/dev-store.js";
import { reserveRevisionWork } from "./store/revision-work.js";

const load = () => import("./store/revision-control.js");
const dirs: string[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const store of stores.splice(0).reverse()) store.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
async function admitted() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-"));
  dirs.push(dir);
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
  return { first, second };
}
const work = (runId: string, revision = 1, generation = 1) => ({
  deploymentId: "dep-1", runId, runtime: runtime(revision), admittedGeneration: generation, attemptId: `attempt-${runId}`, request: { input: runId }, revisionDigest: "sha256:abc"
});
const stop = (version: number, extra: Record<string, unknown> = {}) => ({ deploymentId: "dep-1", runtime: runtime(1), expectedVersion: version, mode: "stopped" as const, actor: "operator", reason: "maintenance", ...extra });

describe("shared deployment control", () => {
  it("creates the control and cancellation tables when a store opens", async () => {
    const { first } = await admitted();
    expect(first.sqlite.prepare("PRAGMA table_info(studio_deployment_control)").all().map((c) => c.name)).toEqual(["deployment_id", "version", "mode", "actor", "reason", "changed_at"]);
    expect(first.sqlite.prepare("PRAGMA table_info(studio_stop_cancellations)").all().map((c) => c.name)).toEqual(["deployment_id", "run_id", "attempt_id", "receipt_id", "state"]);
  });

  it("a stop written by one runtime is observed before peer admission", async () => {
    const { writeDeploymentControl, readDeploymentControl } = await load();
    const { first, second } = await admitted();
    expect(reserveRevisionWork(second.sqlite, work("before"))).toMatchObject({ reserved: true });
    expect(writeDeploymentControl(first.sqlite, stop(0))).toEqual({ written: true, version: 1 });
    // The peer's very next admission, on its own connection, sees the stop and reserves nothing.
    expect(reserveRevisionWork(second.sqlite, work("after"))).toEqual({ reserved: false, reason: "stopped" });
    expect(second.sqlite.prepare("SELECT run_id FROM studio_revision_work").all()).toEqual([{ run_id: "before" }]);
    expect(readDeploymentControl(second.sqlite, "dep-1")).toMatchObject({ version: 1, mode: "stopped", actor: "operator", reason: "maintenance" });
    // An election after the stop does not clear it: a cutover is refused while stopped.
    second.revisionOwnership.register(runtime(2), 60_000);
    expect(() => second.revisionOwnership.activate(runtime(2), 1, 1)).toThrow(/stopped/);
    expect(readDeploymentControl(second.sqlite, "dep-1")).toMatchObject({ version: 1, mode: "stopped" });
  });

  it("STOPPED-GONE-ADMIT a stopped deployment whose admitted boot's lease lapsed (its container was removed) admits the next revision, which stays stopped", async () => {
    const { writeDeploymentControl, readDeploymentControl } = await load();
    const { first, second } = await admitted();
    expect(writeDeploymentControl(first.sqlite, stop(0))).toEqual({ written: true, version: 1 });
    // The admitted boot is gone: its lease is not renewed, so it lapses.
    first.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(JSON.stringify(runtime(1)));
    second.revisionOwnership.register(runtime(2), 60_000);
    expect(second.revisionOwnership.activate(runtime(2), 1, 1)).toBe(2);
    // The stop is kept and binds the boot admitted after it.
    expect(readDeploymentControl(second.sqlite, "dep-1")).toMatchObject({ version: 1, mode: "stopped", actor: "operator" });
    expect(reserveRevisionWork(second.sqlite, work("after", 2, 2))).toEqual({ reserved: false, reason: "stopped" });
  });

  it("resumes: running admits again, emergency refuses, and a replay of the same work is still reported as a duplicate", async () => {
    const { writeDeploymentControl } = await load();
    const { first } = await admitted();
    reserveRevisionWork(first.sqlite, work("kept"));
    writeDeploymentControl(first.sqlite, stop(0));
    expect(reserveRevisionWork(first.sqlite, work("kept"))).toMatchObject({ reserved: false, reason: "duplicate" });
    expect(writeDeploymentControl(first.sqlite, stop(1, { mode: "running", reason: undefined }))).toEqual({ written: true, version: 2 });
    expect(reserveRevisionWork(first.sqlite, work("again"))).toMatchObject({ reserved: true });
    expect(writeDeploymentControl(first.sqlite, stop(2, { mode: "emergency" }))).toEqual({ written: true, version: 3 });
    expect(reserveRevisionWork(first.sqlite, work("blocked"))).toEqual({ reserved: false, reason: "stopped" });
  });

  it("version checks serialize two writers and never decrease", async () => {
    const { writeDeploymentControl, readDeploymentControl } = await load();
    const { first, second } = await admitted();
    expect(writeDeploymentControl(first.sqlite, stop(0))).toEqual({ written: true, version: 1 });
    expect(writeDeploymentControl(second.sqlite, stop(0, { actor: "other" }))).toEqual({ written: false, reason: "version", version: 1 });
    expect(readDeploymentControl(first.sqlite, "dep-1")?.actor).toBe("operator");
    expect(writeDeploymentControl(second.sqlite, stop(1, { mode: "running", actor: "other" }))).toEqual({ written: true, version: 2 });
    expect(writeDeploymentControl(first.sqlite, stop(1))).toEqual({ written: false, reason: "version", version: 2 });
    expect(readDeploymentControl(first.sqlite, "dep-1")).toMatchObject({ version: 2, mode: "running", actor: "other" });
    expect(readDeploymentControl(first.sqlite, "never-written")).toBeUndefined();
  });

  it("refuses a writer without a live lease, bad modes, bad text and a bad version, and writes nothing", async () => {
    const { writeDeploymentControl } = await load();
    const { first } = await admitted();
    expect(() => writeDeploymentControl(first.sqlite, stop(0, { runtime: runtime(9) }))).toThrow("Revision ownership lost");
    for (const bad of [{ mode: "paused" }, { actor: "" }, { actor: "x".repeat(206) }, { reason: "x".repeat(281) }, { expectedVersion: -1 }, { expectedVersion: 1.5 }, { deploymentId: "" }]) {
      expect(() => writeDeploymentControl(first.sqlite, stop(0, bad))).toThrow();
    }
    first.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0");
    expect(() => writeDeploymentControl(first.sqlite, stop(0))).toThrow("Revision ownership lost");
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_deployment_control").get()?.n).toBe(0);
  });

  it("refuses a missing runtime identity with a typed error, not a property read on undefined", async () => {
    const { writeDeploymentControl } = await load();
    const { first } = await admitted();
    expect(() => writeDeploymentControl(first.sqlite, stop(0, { runtime: undefined }))).toThrow("Invalid deployment control");
  });

  it("refuses every write while OMEGA_DEPLOY_REVISION_OVERLAP is off (=0)", async () => {
    const { writeDeploymentControl, enrollStopCancellation, importLegacyStop } = await load();
    const { first } = await admitted();
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "0");
    expect(() => writeDeploymentControl(first.sqlite, stop(0))).toThrow("Revision overlap is not enabled");
    expect(() => enrollStopCancellation(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), runId: "r", attemptId: "a", receiptId: "x" })).toThrow("Revision overlap is not enabled");
    expect(() => importLegacyStop(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), legacy: { by: "op", at: "2026-11-19T00:00:00.000Z" } })).toThrow("Revision overlap is not enabled");
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_deployment_control").get()?.n).toBe(0);
  });

  it("assertDeploymentRunning throws the deployment_stopped error a stopped deployment already gives", async () => {
    const { writeDeploymentControl, assertDeploymentRunning } = await load();
    const { first, second } = await admitted();
    expect(() => assertDeploymentRunning(second.sqlite, "dep-1")).not.toThrow();
    writeDeploymentControl(first.sqlite, stop(0));
    expect(() => assertDeploymentRunning(second.sqlite, "dep-1")).toThrow(expect.objectContaining({ code: "deployment_stopped" }));
  });
});

describe("stop cancellation obligations", () => {
  const key = (extra: Record<string, string> = {}) => ({ deploymentId: "dep-1", runtime: runtime(1), runId: "run-1", attemptId: "attempt-1", receiptId: "receipt-1", ...extra });
  it("records one pending obligation per attempt, settles it once, and shares it across connections", async () => {
    const { enrollStopCancellation, settleStopCancellation, pendingStopCancellations } = await load();
    const { first, second } = await admitted();
    expect(enrollStopCancellation(first.sqlite, key())).toEqual({ enrolled: true, receiptId: "receipt-1", state: "pending" });
    expect(enrollStopCancellation(second.sqlite, key({ receiptId: "receipt-other" }))).toEqual({ enrolled: false, receiptId: "receipt-1", state: "pending" });
    expect(enrollStopCancellation(second.sqlite, key({ attemptId: "attempt-2", receiptId: "receipt-2" }))).toMatchObject({ enrolled: true });
    expect(pendingStopCancellations(first.sqlite, "dep-1").map((row) => row.attemptId)).toEqual(["attempt-1", "attempt-2"]);
    expect(settleStopCancellation(second.sqlite, { deploymentId: "dep-1", runtime: runtime(1), runId: "run-1", attemptId: "attempt-1" })).toBe(true);
    expect(settleStopCancellation(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), runId: "run-1", attemptId: "attempt-1" })).toBe(false);
    expect(pendingStopCancellations(first.sqlite, "dep-1").map((row) => row.attemptId)).toEqual(["attempt-2"]);
    expect(enrollStopCancellation(first.sqlite, key({ receiptId: "receipt-3" }))).toMatchObject({ enrolled: false, state: "settled" });
  });

  it("refuses a receipt id that another attempt already owns", async () => {
    const { enrollStopCancellation } = await load();
    const { first } = await admitted();
    enrollStopCancellation(first.sqlite, key());
    expect(() => enrollStopCancellation(first.sqlite, key({ attemptId: "attempt-2" }))).toThrow();
    expect(first.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_stop_cancellations").get()?.n).toBe(1);
  });
});

describe("legacy stop import", () => {
  const legacy = { by: "operator", reason: "old stop", at: "2026-11-19T01:02:03.000Z" };
  it("imports a persisted stop once, before overlap eligibility, as version 1", async () => {
    const { importLegacyStop, readDeploymentControl } = await load();
    const { first } = await admitted();
    expect(importLegacyStop(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), legacy })).toEqual({ imported: true, version: 1 });
    expect(readDeploymentControl(first.sqlite, "dep-1")).toMatchObject({ version: 1, mode: "stopped", actor: "operator", reason: "old stop", changedAt: Date.parse(legacy.at) });
    expect(importLegacyStop(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), legacy: { ...legacy, by: "someone" } })).toEqual({ imported: false, version: 1 });
    expect(readDeploymentControl(first.sqlite, "dep-1")?.actor).toBe("operator");
  });
  it("imports nothing for a running legacy deployment, and nothing once work was accepted under overlap", async () => {
    const { importLegacyStop, readDeploymentControl } = await load();
    const { first } = await admitted();
    expect(importLegacyStop(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), legacy: null })).toEqual({ imported: false, version: 0 });
    reserveRevisionWork(first.sqlite, work("accepted"));
    expect(() => importLegacyStop(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), legacy })).toThrow("Revision overlap already eligible");
    expect(readDeploymentControl(first.sqlite, "dep-1")).toBeUndefined();
  });
  it("refuses a malformed legacy stop", async () => {
    const { importLegacyStop } = await load();
    const { first } = await admitted();
    for (const bad of [{ ...legacy, at: "not a date" }, { ...legacy, by: "" }, { ...legacy, reason: "x".repeat(281) }]) {
      expect(() => importLegacyStop(first.sqlite, { deploymentId: "dep-1", runtime: runtime(1), legacy: bad })).toThrow();
    }
  });
});
