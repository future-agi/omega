// An emergency stop cancels in-flight runs of every process of the deployment through the shared cancellation
// ledger, and its acknowledgement waits for their settlement or says incomplete. Two servers on one SQLite file stand in for
// two processes (A holds generation 1 and drains, B is elected generation 2). With revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioReceiptList } from "@omega/studio-protocol";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "emergency-deployment";
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
/** A fixture whose model call never answers by itself: only a cancel ends the run. */
function fixture() {
  const model = functionModel({ id: "emergency-gated", respond: () => new Promise<string>(() => undefined) });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}
async function servers(options: { flag?: boolean; peerSweepMs?: number } = {}) {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", options.flag === false ? "0" : "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-emergency-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision } });
    cleanups.push(() => store.close());
    return store;
  };
  const storeA = await open(1), storeB = await open(2);
  storeA.revisionOwnership.register(one, 300_000);
  storeA.revisionOwnership.activate(one, 0, 1);
  const serve = async (store: StudioDevStore, runtime: RuntimeIdentity, sweep: number) => {
    const handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: sweep });
    cleanups.push(() => handle.close());
    return new StudioClient({ baseUrl: handle.url, token: handle.token });
  };
  const a = await serve(storeA, one, 20), b = await serve(storeB, two, options.peerSweepMs ?? 20);
  const electB = () => { storeB.revisionOwnership.register(two, 300_000); storeB.revisionOwnership.activate(two, 1, 1); };
  return { storeA, storeB, a, b, electB };
}
async function running(client: StudioClient, store: StudioDevStore): Promise<string> {
  const { id: runId } = await client.run({ input: "work" }, { background: true });
  await vi.waitFor(() => expect(store.index.get(runId)?.status).toBe("running"), { timeout: 5_000, interval: 10 });
  return runId;
}
const ledger = (store: StudioDevStore) => store.sqlite.prepare("SELECT run_id, attempt_id, state FROM studio_stop_cancellations ORDER BY run_id").all();
const stopReceipt = async (client: StudioClient) =>
  (await client.send<StudioReceiptList>("GET", "/studio/v1/receipts")).receipts.find((item) => item.action === "deployment.stop");
const post = (client: StudioClient, route: string, body: Record<string, unknown>) => client.send("POST", `/studio/v1/deployment/${route}`, body);

describe("emergency stop across processes", () => {
  it("emergency stop cancels both generations before confirmed acknowledgement", async () => {
    const { storeA, storeB, a, b, electB } = await servers();
    const runA = await running(a, storeA);
    electB();
    const runB = await running(b, storeB);
    await post(a, "stop", { by: "operator", reason: "incident", cancelInFlight: true });
    // The acknowledgement has returned: both attempts are enrolled in the shared ledger and both are settled.
    expect(ledger(storeB)).toEqual([
      { run_id: runA, attempt_id: storeA.index.get(runA)?.owner?.attempt ?? expect.any(String), state: "settled" },
      { run_id: runB, attempt_id: expect.any(String), state: "settled" }
    ].sort((x, y) => (x.run_id < y.run_id ? -1 : 1)));
    expect(storeB.index.get(runB)?.status).toBe("cancelled");
    expect(storeA.index.get(runA)?.status).toBe("cancelled");
    expect((await stopReceipt(a))?.detail).toMatchObject({ cancelInFlight: true, incomplete: 0 });
  });

  it("an acknowledgement that cannot confirm a peer's settlement says incomplete, never complete", async () => {
    const { storeA, storeB, a, b, electB } = await servers({ peerSweepMs: 600_000 });
    electB();
    const runB = await running(b, storeB);
    await post(a, "stop", { by: "operator", cancelInFlight: true });
    expect(ledger(storeA)).toEqual([{ run_id: runB, attempt_id: expect.any(String), state: "pending" }]);
    expect((await stopReceipt(a))?.detail).toMatchObject({ cancelInFlight: true, incomplete: 1 });
    expect(storeB.index.get(runB)?.status).toBe("running");
  }, 20_000);

  it("an ordinary stop preserves the queued owner", async () => {
    const { storeA, storeB, a, b, electB } = await servers();
    electB();
    const { id: runId } = await b.run({ input: "later", afterSeconds: 3600 }, { background: true });
    const before = storeB.policies.get(runId);
    await post(a, "stop", { by: "operator" });
    expect(storeA.index.get(runId)?.status).toBe("queued");
    expect(storeA.policies.get(runId)).toEqual(before);
    expect(ledger(storeA)).toEqual([]);
  });

  it("flag off: a stop cancels only this process's runs, as today", async () => {
    const { storeA, a } = await servers({ flag: false });
    const runA = await running(a, storeA);
    await post(a, "stop", { by: "operator", cancelInFlight: true });
    expect(storeA.index.get(runA)?.status).toBe("cancelled");
    expect(ledger(storeA)).toEqual([]);
  });
});

describe("the stop-ledger mutators check the caller's lease in their own transaction", () => {
  it("enroll, settle and legacy import refuse a caller without an active or draining unexpired lease", async () => {
    const control = await import("./store/revision-control.js");
    const { storeA } = await servers();
    const stranger: RuntimeIdentity = { ...one, runtimeId: "stranger", incarnation: "boot-x" };
    const key = { deploymentId: DEPLOYMENT, runId: "run-1", attemptId: "attempt-1" };
    for (const runtime of [stranger, undefined]) {
      expect(() => control.enrollStopCancellation(storeA.sqlite, { ...key, receiptId: "r-1", runtime } as never)).toThrow();
      expect(() => control.importLegacyStop(storeA.sqlite, { deploymentId: DEPLOYMENT, runtime, legacy: { by: "op", at: "2026-11-19T00:00:00.000Z" } } as never)).toThrow();
    }
    expect(control.enrollStopCancellation(storeA.sqlite, { ...key, receiptId: "r-1", runtime: one })).toMatchObject({ enrolled: true });
    expect(() => control.settleStopCancellation(storeA.sqlite, { ...key, runtime: stranger } as never)).toThrow("Revision ownership lost");
    storeA.sqlite.exec("UPDATE studio_runtime_leases SET expires_at = 0");
    expect(() => control.settleStopCancellation(storeA.sqlite, { ...key, runtime: one })).toThrow("Revision ownership lost");
    expect(() => control.enrollStopCancellation(storeA.sqlite, { ...key, attemptId: "attempt-2", receiptId: "r-2", runtime: one })).toThrow("Revision ownership lost");
    expect(ledger(storeA)).toEqual([{ run_id: "run-1", attempt_id: "attempt-1", state: "pending" }]);
    expect(storeA.sqlite.prepare("SELECT COUNT(*) AS n FROM studio_deployment_control").get()?.n).toBe(0);
  });
});
