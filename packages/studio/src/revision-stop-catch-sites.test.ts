// Each failure the stop's effects swallow (deployment-stop-effects.ts) leaves the stop pending and retried, not reported done:
// a reconcile pass answers a non-zero count or -1 (unknown) while the failure lasts, the stop's acknowledgement says incomplete,
// and once the failure is gone a later pass cancels the run and settles its row (count 0). Servers on one SQLite file stand in
// for the processes of one deployment; each server's sweep tick is set far out, so the case runs every pass itself. The model
// is a function model whose call answers only to a cancel: no provider is called.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioReceiptList } from "@omega/studio-protocol";
import { reconcileStudioStopCancellations } from "./deployment-stop-effects.js";
import type { StudioDeploymentStop } from "./deployment-stop.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { readDeploymentControl, writeDeploymentControl } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "catch-sites-deployment";
/** No sweep tick within a case: every reconcile pass is the case's own call. */
const NO_SWEEP_MS = 2_147_483_647;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
function fixture() {
  const model = functionModel({ id: "catch-sites-gated", respond: () => new Promise<string>(() => undefined) });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}
async function servers() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-catch-sites-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision } });
    cleanups.push(() => store.close());
    return store;
  };
  const serve = async (store: StudioDevStore, runtime: RuntimeIdentity) => {
    const handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: NO_SWEEP_MS });
    cleanups.push(() => handle.close());
    return { client: new StudioClient({ baseUrl: handle.url, token: handle.token }), stop: handle.deploymentStop };
  };
  const storeA = await open(1);
  storeA.revisionOwnership.register(one, 300_000);
  expect(storeA.revisionOwnership.activate(one, 0, 1)).toBe(1);
  const a = await serve(storeA, one);
  /** B on the same file, elected generation 2 (A drains). */
  const addB = async () => {
    const storeB = await open(2), b = await serve(storeB, two);
    storeB.revisionOwnership.register(two, 300_000);
    expect(storeB.revisionOwnership.activate(two, 1, 1)).toBe(2);
    return { storeB, b };
  };
  return { storeA, a, addB };
}
async function running(client: StudioClient, store: StudioDevStore): Promise<string> {
  const { id: runId } = await client.run({ input: "work" }, { background: true });
  await vi.waitFor(() => expect(store.index.get(runId)?.status).toBe("running"), { timeout: 5_000, interval: 10 });
  return runId;
}
/** An emergency stop written straight to the row with A's lease: nothing is enrolled in the shared cancellation ledger. */
function emergencyRow(store: StudioDevStore) {
  const expectedVersion = readDeploymentControl(store.sqlite, DEPLOYMENT)?.version ?? 0;
  expect(writeDeploymentControl(store.sqlite, { deploymentId: DEPLOYMENT, runtime: one, expectedVersion, mode: "emergency", actor: "operator", reason: "incident" }))
    .toEqual({ written: true, version: expectedVersion + 1 });
}
const rows = (store: StudioDevStore) => store.sqlite.prepare("SELECT run_id, state FROM studio_stop_cancellations ORDER BY run_id").all();
const pass = (stop: StudioDeploymentStop) => reconcileStudioStopCancellations(stop);
/** Three passes in a row while the failure lasts: none of them may answer 0. */
async function passes(stop: StudioDeploymentStop): Promise<number[]> {
  const counts: number[] = [];
  for (let step = 0; step < 3; step++) { counts.push(await pass(stop)); await new Promise((resolve) => setTimeout(resolve, 20)); }
  return counts;
}
/** With the failure gone, a later pass cancels the run and settles its row. */
async function settles(stop: StudioDeploymentStop, store: StudioDevStore, runId: string) {
  await vi.waitFor(async () => {
    expect(await pass(stop)).toBe(0);
    expect(store.index.get(runId)?.status).toBe("cancelled");
  }, { timeout: 8_000, interval: 25 });
  expect(rows(store)).toEqual([{ run_id: runId, state: "settled" }]);
}

describe("each swallowed failure in the stop's effects leaves the stop pending and retried", () => {
  it("an enrolment that fails under an emergency row is reported unknown, and a later pass cancels the run", async () => {
    const { storeA, a } = await servers();
    const runId = await running(a.client, storeA);
    emergencyRow(storeA);
    vi.spyOn(storeA.revisionLedger, "enrollStopCancellation").mockRejectedValue(new Error("lease lost"));
    const counts = await passes(a.stop);
    expect({ counts, rows: rows(storeA), status: storeA.index.get(runId)?.status }).toEqual({ counts: [-1, -1, -1], rows: [], status: "running" });
    vi.mocked(storeA.revisionLedger.enrollStopCancellation).mockRestore();
    await settles(a.stop, storeA, runId);
  }, 20_000);

  it("a settle that fails leaves the ended run's row pending, and a later pass settles it", async () => {
    const { storeA, a } = await servers();
    const runId = await running(a.client, storeA);
    emergencyRow(storeA);
    vi.spyOn(storeA.revisionLedger, "settleStopCancellation").mockRejectedValue(new Error("lease lost"));
    await vi.waitFor(async () => {
      await pass(a.stop);
      expect(storeA.index.get(runId)?.status).toBe("cancelled");
    }, { timeout: 8_000, interval: 25 });
    const counts = await passes(a.stop);
    expect({ counts, rows: rows(storeA) }).toEqual({ counts: [1, 1, 1], rows: [{ run_id: runId, state: "pending" }] });
    vi.mocked(storeA.revisionLedger.settleStopCancellation).mockRestore();
    await settles(a.stop, storeA, runId);
  }, 20_000);

  it("a cancel that fails leaves the run's row pending, and a later pass cancels the run", async () => {
    const { storeA, a } = await servers();
    const runId = await running(a.client, storeA);
    emergencyRow(storeA);
    // The cancel reads the run from the run store first: that read fails for this run, so the cancel fails.
    const index = storeA.runStore.index, get = index.get.bind(index);
    vi.spyOn(index, "get").mockImplementation((id: string) => id === runId ? Promise.reject(new Error("run store outage")) : get(id));
    const counts = await passes(a.stop);
    expect({ counts, rows: rows(storeA), status: storeA.index.get(runId)?.status })
      .toEqual({ counts: [1, 1, 1], rows: [{ run_id: runId, state: "pending" }], status: "running" });
    vi.mocked(index.get).mockRestore();
    await settles(a.stop, storeA, runId);
  }, 20_000);

  it("a pass whose row read fails answers -1, and a later pass cancels the run", async () => {
    const { storeA, a } = await servers();
    const runId = await running(a.client, storeA);
    emergencyRow(storeA);
    vi.spyOn(storeA.revisionLedger, "readDeploymentControl").mockRejectedValue(new Error("ledger outage"));
    const counts = await passes(a.stop);
    expect({ counts, rows: rows(storeA), status: storeA.index.get(runId)?.status }).toEqual({ counts: [-1, -1, -1], rows: [], status: "running" });
    vi.mocked(storeA.revisionLedger.readDeploymentControl).mockRestore();
    await settles(a.stop, storeA, runId);
  }, 20_000);

  it("a stopper that cannot enroll a peer's run says incomplete, and the peer's later pass cancels the run", async () => {
    const { storeA, a, addB } = await servers();
    const { storeB, b } = await addB();
    const runId = await running(b.client, storeB);
    vi.spyOn(storeA.revisionLedger, "enrollStopCancellation").mockRejectedValue(new Error("lease lost"));
    await a.client.send("POST", "/studio/v1/deployment/stop", { by: "operator", reason: "incident", cancelInFlight: true });
    const receipt = (await a.client.send<StudioReceiptList>("GET", "/studio/v1/receipts")).receipts.find((item) => item.action === "deployment.stop" && item.runId == null);
    expect({ detail: receipt?.detail, rows: rows(storeA), status: storeB.index.get(runId)?.status })
      .toMatchObject({ detail: { cancelInFlight: true, incomplete: 1 }, rows: [], status: "running" });
    vi.mocked(storeA.revisionLedger.enrollStopCancellation).mockRestore();
    await settles(b.stop, storeB, runId);
    expect(await pass(a.stop)).toBe(0);
  }, 20_000);
});
