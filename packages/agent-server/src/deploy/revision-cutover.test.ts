// S5i: real SQLite, record locks, prepared activation and loopback HTTP; no Docker/process-death proof.
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareAgentServerRevision } from "../serve/agent-server-revision.js";
import { startRevisionControlServer, type RevisionActivationReceipt, type RevisionActivationRequest } from "../serve/revision-control.js";
import { createRevisionRuntime } from "../serve/revision-runtime.js";
import * as records from "./local-record.js";
import { revisionControl, type ActivationReceipt } from "./revision-control-client.js";

type Runtime = RevisionActivationRequest["runtime"];
type Compensation = RevisionActivationRequest & { candidate: Runtime };
type Outcome = { phase: "unknown" } | { phase: "active"; receipt: ActivationReceipt }
  | { phase: "restored"; receipt: ActivationReceipt; cleanupCandidateId: string };
type Reconcile = (root: string, name: string, generation: number, bearer: string, deadCandidateId?: string) => Promise<Outcome>;
type Restore = (root: string, name: string, generation: number, request: RevisionActivationRequest, receipt: ActivationReceipt) => void;
const NAME = "pending-reconcile-fixture";
const OLD_ID = "a".repeat(64), CANDIDATE_ID = "b".repeat(64);
const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const source = new URL("./revision-cutover.ts", import.meta.url);
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});

// Explicit BASE driver: a follow-on deployment can only try the existing reservation API.
// It refuses an outstanding reservation; it has no recovery path. Missing modules never fail collection.
const baseReconcile: Reconcile = async (root, name, generation) => {
  const pending = records.readLocalRecord(root, name)!.pendingCutover!;
  try {
    records.reservePendingCutover(root, name, generation, pending, pending.candidateContainerId, pending.controlUrl);
  } catch { return { phase: "unknown" }; }
  return { phase: "unknown" };
};
async function fixture() {
  const reconcile: Reconcile = existsSync(fileURLToPath(source))
    ? (await import(/* @vite-ignore */ source.href) as { reconcilePendingCutover: Reconcile }).reconcilePendingCutover
    : baseReconcile;
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "pending-reconcile-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const storePath = path.join(root, "studio.sqlite");
  const store = await StudioDevStore.open({ location: storePath });
  cleanups.push(() => store.close());
  const old = createRevisionRuntime({ name: NAME, revision: 1 }, { expectedAdmissionGeneration: 0, leaseMs: 300_000 });
  old.start(store, () => {});
  cleanups.push(() => old.stop());
  const bearer = randomUUID();
  const tokenDigest = `sha256:${createHash("sha256").update(bearer).digest("hex")}`;
  const config = { projectPath: FIXTURE, storePath, host: "127.0.0.1", port: 0, token: bearer,
    env: { OMEGA_DEPLOY_NAME: NAME, OMEGA_DEPLOY_REVISION: "2" }, graceMs: 1_000 };
  const prepared = prepareAgentServerRevision(config);
  cleanups.push(() => prepared.close());
  const runtime = (await prepared.ready()).runtime!;
  const request: RevisionActivationRequest = { operationId: "recover-one", runtime, expectedAdmissionGeneration: 1 };
  let receipt: RevisionActivationReceipt | undefined;
  const activate = vi.fn(async (given: RevisionActivationRequest) => receipt = await prepared.activate(given));
  const candidate = await startRevisionControlServer({ host: "127.0.0.1", port: 0, tokenDigest,
    ready: async () => ({ protocol: 1, phase: "prepared", runtime }), activate,
    state: async () => {
      if (!receipt) return { protocol: 1, phase: "prepared", runtime };
      try { store.revisionOwnership.withAdmission(runtime, receipt.committedAdmissionGeneration, () => {}); return receipt; }
      catch { return { protocol: 1, phase: "ownership-lost", runtime, operationId: request.operationId }; }
    }
  });
  cleanups.push(() => candidate.close(50));
  const bootstrap: RevisionActivationReceipt = { protocol: 1, phase: "active", runtime: old.identity,
    operationId: "bootstrap", committedAdmissionGeneration: 1 };
  const seam = old as typeof old & { compensate?: (request: Compensation) => RevisionActivationReceipt };
  const compensate = vi.fn(async (given: Compensation) => {
    // BASE has admission checking but no conditional re-election of its draining controller.
    if (seam.compensate) return seam.compensate(given);
    old.check();
    return bootstrap;
  });
  const oldOptions = { host: "127.0.0.1", port: 0, tokenDigest,
    ready: async () => ({ protocol: 1 as const, phase: "prepared" as const, runtime: old.identity }),
    activate: async () => { throw new Error("Old controller must not bootstrap again"); },
    state: async () => { old.check(); return bootstrap; }, compensate };
  const oldControl = await startRevisionControlServer(oldOptions);
  cleanups.push(() => oldControl.close(50));
  const candidateUrl = `http://127.0.0.1:${candidate.port}`, oldUrl = `http://127.0.0.1:${oldControl.port}`;
  records.writeLocalRecord(root, {
    schema: "omega-local-deployment/1", name: NAME, prefix: "fixture", port: 18080, studio: true,
    volume: "fixture-data", current: 1,
    revisions: [{ revision: 1, image: "fixture:r1", container: "fixture-r1", createdAt: "2026-01-01T00:00:00Z",
      status: "live", bundleSha256: "a", contentSha256: "b" }],
    managed: { containerId: OLD_ID, controlUrl: oldUrl, receipt: bootstrap }
  }, 0);
  records.reservePendingCutover(root, NAME, 1, request, CANDIDATE_ID, candidateUrl);
  const read = () => records.readLocalRecord(root, NAME)!;
  const recover = (deadCandidateId?: string) => reconcile(root, NAME, records.localRecordGeneration(read()), bearer, deadCandidateId);
  const admission = () => store.sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(NAME);
  const acknowledge = () => revisionControl(candidateUrl, bearer, runtime, "activate", request);
  const die = async () => { await prepared.close(); await candidate.close(50); };
  return { root, store, old, oldControl, oldUrl, candidate, candidateUrl, bearer, config, prepared, runtime, request,
    read, recover, reconcile, admission, activate, compensate, acknowledge, die };
}

function loseNextResponse(route: string) {
  const transport = globalThis.fetch;
  let lost = false;
  vi.stubGlobal("fetch", vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const response = await transport(input, init);
    if (!lost && String(input).endsWith(route) && response.ok) {
      lost = true;
      await response.arrayBuffer();
      throw new Error("Fixture discarded a delivered response");
    }
    return response;
  }));
}

describe("pending acknowledgement recovery and conditional compensation", () => {
  it("a crash after host pending CAS resumes the same acknowledgement", async () => {
    const f = await fixture(); // A new invocation gets only the persisted record, not the original request closure.
    const reserved = f.read();
    expect(f.admission()).toMatchObject({ generation: 1, identity: JSON.stringify(f.old.identity) });
    const result = await f.recover();
    expect(result).toMatchObject({ phase: "active", receipt: { operationId: f.request.operationId, runtime: f.runtime, committedAdmissionGeneration: 2 } });
    expect(f.activate).toHaveBeenCalledExactlyOnceWith(f.request);
    expect(f.read()).toEqual(reserved); // Serving/entry health and endpoint publication belong to the caller.
    expect(f.admission()).toMatchObject({ generation: 2, identity: JSON.stringify(f.runtime) });
    expect(await f.recover()).toEqual(result);
    expect(f.activate).toHaveBeenCalledTimes(1);
    expect(f.compensate).not.toHaveBeenCalled();
    expect(() => records.reservePendingCutover(f.root, NAME, 2, f.request, CANDIDATE_ID, f.candidateUrl)).toThrow(/pending/i);
  });

  it("a lost response after SQLite activation does not delete the active candidate", async () => {
    const f = await fixture();
    loseNextResponse("/revision/activate");
    const result = await f.recover();
    expect(result).toMatchObject({ phase: "active", receipt: { runtime: f.runtime, committedAdmissionGeneration: 2 } });
    expect(result).not.toHaveProperty("cleanupCandidateId");
    expect(f.activate).toHaveBeenCalledTimes(1);
    expect(f.compensate).not.toHaveBeenCalled();
    expect(f.candidate.server.listening).toBe(true);
    expect(f.read()).toMatchObject({ current: 1, port: 18080, generation: 2, pendingCutover: { operationId: f.request.operationId } });
    expect(f.admission()).toMatchObject({ generation: 2, identity: JSON.stringify(f.runtime) });
    // Unobservable authority is not a claim that the old runtime was restored.
    await f.die();
    await f.oldControl.close(50);
    const before = f.read();
    expect(await f.recover(CANDIDATE_ID)).toEqual({ phase: "unknown" });
    expect(f.read()).toEqual(before);
  });

  it("candidate death after activation compensates only the still-current generation", async () => {
    const f = await fixture();
    await f.acknowledge();
    await f.die();
    const reserved = f.read();
    expect(await f.recover("c".repeat(64))).toEqual({ phase: "unknown" });
    expect(f.compensate).not.toHaveBeenCalled();
    expect(f.read()).toEqual(reserved);
    // Synthetic old accepted work is an ownership-preservation control, not a running-workflow claim.
    f.store.sqlite.exec("CREATE TABLE fixture_old_work (id TEXT PRIMARY KEY, runtime TEXT NOT NULL)");
    f.store.sqlite.prepare("INSERT INTO fixture_old_work VALUES (?, ?)").run("accepted-before-cutover", JSON.stringify(f.old.identity));
    const beforeWork = f.store.sqlite.prepare("SELECT * FROM fixture_old_work").all();
    const restored = await f.recover(CANDIDATE_ID);
    expect(restored).toMatchObject({ phase: "restored", cleanupCandidateId: CANDIDATE_ID,
      receipt: { runtime: f.old.identity, operationId: f.request.operationId, committedAdmissionGeneration: 3 } });
    expect(f.old.check()).toBe(3);
    expect(f.admission()).toMatchObject({ generation: 3, identity: JSON.stringify(f.old.identity) });
    expect(f.read()).toMatchObject({ current: 1, port: 18080, generation: 3,
      managed: { containerId: OLD_ID, receipt: { committedAdmissionGeneration: 3 } } });
    expect(f.read()).not.toHaveProperty("pendingCutover");
    expect(f.store.sqlite.prepare("SELECT * FROM fixture_old_work").all()).toEqual(beforeWork);

    const g = await fixture();
    await g.acknowledge();
    await g.die();
    const successor = createRevisionRuntime({ name: NAME, revision: 3 }, { expectedAdmissionGeneration: 2 });
    successor.start(g.store, () => {});
    cleanups.push(() => successor.stop());
    const before = g.read();
    expect(await g.recover(CANDIDATE_ID)).toEqual({ phase: "unknown" });
    expect(g.read()).toEqual(before);
    expect(g.admission()).toMatchObject({ generation: 3, identity: JSON.stringify(successor.identity) });
  });

  it("an old acknowledgement cannot reactivate a superseded or restarted boot", async () => {
    const f = await fixture();
    await f.acknowledge();
    // Lose the old controller's compensation response: SQLite moved, host reservation did not.
    await f.candidate.close(50);
    loseNextResponse("/revision/compensate");
    expect(await f.recover(CANDIDATE_ID)).toEqual({ phase: "unknown" });
    expect(f.admission()).toMatchObject({ generation: 3, identity: JSON.stringify(f.old.identity) });
    expect(f.read()).toHaveProperty("pendingCutover");
    expect(await f.recover(CANDIDATE_ID)).toMatchObject({ phase: "restored", receipt: { committedAdmissionGeneration: 3 } });
    expect(f.admission()?.generation).toBe(3); // Retry returns the same receipt without another election.
    await expect(f.prepared.activate(f.request)).rejects.toThrow();
    const restarted = prepareAgentServerRevision(f.config);
    cleanups.push(() => restarted.close());
    const boot = (await restarted.ready()).runtime!;
    expect(boot.incarnation).not.toBe(f.runtime.incarnation);
    await expect(restarted.activate(f.request)).rejects.toThrow();
    const seam = f.old as typeof f.old & { compensate?: (request: Compensation) => RevisionActivationReceipt };
    const compensation: Compensation = { ...f.request, runtime: f.old.identity, candidate: f.runtime, expectedAdmissionGeneration: 2 };
    expect(() => seam.compensate!(Object.create(compensation) as Compensation)).toThrow();
    expect(() => seam.compensate!({ ...compensation, runtime: { ...f.old.identity, incarnation: "restarted-old" } })).toThrow();
    expect(() => seam.compensate!({ ...compensation, candidate: { ...f.runtime, incarnation: "wrong-candidate" } })).toThrow();
    const successor = createRevisionRuntime({ name: NAME, revision: 3 }, { expectedAdmissionGeneration: 3 });
    successor.start(f.store, () => {});
    cleanups.push(() => successor.stop());
    expect(() => seam.compensate!(compensation)).toThrow();
    expect(f.admission()).toMatchObject({ generation: 4, identity: JSON.stringify(successor.identity) });
  });

  it("does not acknowledge under a stale host generation or compensate without a live old controller", async () => {
    const f = await fixture();
    expect(await f.reconcile(f.root, NAME, 1, f.bearer)).toEqual({ phase: "unknown" });
    expect(f.activate).not.toHaveBeenCalled();
    await f.acknowledge();
    await f.die();
    f.old.revoke();
    const before = f.read();
    expect(await f.recover(CANDIDATE_ID)).toEqual({ phase: "unknown" });
    expect(f.read()).toEqual(before);
    expect(f.admission()).toMatchObject({ generation: 2, identity: JSON.stringify(f.runtime) });
  });

  it("restoration keeps the pending record on a generation or operation mismatch", async () => {
    const f = await fixture();
    const api = records as typeof records & { restorePendingCutover?: Restore };
    const restore: Restore = api.restorePendingCutover ?? (() => { throw new Error("No restoration on BASE"); });
    const receipt: ActivationReceipt = { phase: "active", operationId: f.request.operationId, runtime: f.old.identity, committedAdmissionGeneration: 3 };
    const before = f.read();
    expect(() => restore(f.root, NAME, 1, f.request, receipt)).toThrow();
    expect(() => restore(f.root, NAME, 2, { ...f.request, operationId: "other" }, receipt)).toThrow();
    expect(() => restore(f.root, NAME, 2, f.request, { ...receipt, committedAdmissionGeneration: 2 })).toThrow();
    expect(() => restore(f.root, NAME, 2, Object.create(f.request) as RevisionActivationRequest, receipt)).toThrow();
    expect(f.read()).toEqual(before);
  });
});
