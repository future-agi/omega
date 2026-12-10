// fi-sec findings on the shared-row deployment stop, two Studio servers on one SQLite file. Revision overlap is on; A holds
// generation 1 and drains, B is elected generation 2 before any stop, so B is the server that admits runs.
// 1. A read does not authorize a resume: B's emergency stop over A's plain stop holds when a reader GETs A and a resume on A,
//    which only saw its own plain stop, carries no version. The GET reports the row's stop and the version it reflects.
// 3. A re-stop asking cancelInFlight on a server that holds a plain stop escalates: an emergency at a new row version, the
//    in-flight run cancelled, a deployment.stop receipt that says cancelInFlight.
// The model is a function model only a cancel ends; no provider is called.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioReceiptList } from "@omega/studio-protocol";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { readDeploymentControl } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "fisec-deployment";
const SWEEP_MS = 20;
/** One sweep interval, plus a generous margin for a loaded test host. */
const BOUND_MS = SWEEP_MS + 2_000;
const CASE_MS = 30_000;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
function fixture() {
  const model = functionModel({ id: "fisec-gated", respond: () => new Promise<string>(() => undefined) });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}
function once(close: () => void | Promise<void>): () => Promise<void> {
  let done: Promise<void> | undefined;
  return () => (done ??= Promise.resolve().then(close));
}
async function servers() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-fisec-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const location = path.join(dir, "studio.sqlite");
  const open = async (revision: number) => {
    const store = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision } });
    cleanups.push(once(() => store.close()));
    return store;
  };
  const serve = async (store: StudioDevStore, runtime: RuntimeIdentity) => {
    const handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: SWEEP_MS });
    cleanups.push(once(() => handle.close()));
    return new StudioClient({ baseUrl: handle.url, token: handle.token });
  };
  const storeA = await open(1), storeB = await open(2);
  storeA.revisionOwnership.register(one, 300_000);
  expect(storeA.revisionOwnership.activate(one, 0, 1)).toBe(1);
  const a = await serve(storeA, one), b = await serve(storeB, two);
  storeB.revisionOwnership.register(two, 300_000);
  expect(storeB.revisionOwnership.activate(two, 1, 1)).toBe(2);
  return { storeA, storeB, a, b };
}
interface StopState { readonly stopped: { readonly at: string; readonly by: string; readonly reason?: string; readonly cancelInFlight: boolean } | null; readonly version?: number }
const post = (client: StudioClient, route: string, body: Record<string, unknown> = {}) => client.send<StopState>("POST", `/studio/v1/deployment/${route}`, body);
const get = (client: StudioClient) => client.send<StopState>("GET", "/studio/v1/deployment/stop");
const control = (store: StudioDevStore) => readDeploymentControl(store.sqlite, DEPLOYMENT);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const answerOf = (work: Promise<unknown>) => work.then(() => "ok", (error: unknown) => `${String((error as { status?: unknown }).status ?? "")} ${String((error as { code?: unknown }).code ?? error)}`);
/** A background start: its status, or the refusal's code and HTTP status. */
const start = (client: StudioClient) => client.run({ input: "work" }, { background: true })
  .then((run) => String(run.status), (error: unknown) => `${String((error as { code?: unknown }).code ?? error)} ${String((error as { status?: unknown }).status ?? "")}`);
async function running(client: StudioClient, store: StudioDevStore): Promise<string> {
  const { id: runId } = await client.run({ input: "work" }, { background: true });
  await vi.waitFor(() => expect(store.index.get(runId)?.status).toBe("running"), { timeout: 5_000, interval: 10 });
  return runId;
}
/** The run's status once it is cancelled, or the status it holds when the bound runs out. */
async function settled(store: StudioDevStore, runId: string): Promise<string | undefined> {
  const deadline = Date.now() + BOUND_MS;
  while (Date.now() < deadline && store.index.get(runId)?.status !== "cancelled") await sleep(10);
  return store.index.get(runId)?.status;
}
/** The deployment.stop receipts a stop call wrote (not the per-run late-execution ones), oldest first. */
const stopReceipts = async (client: StudioClient) => (await client.send<StudioReceiptList>("GET", "/studio/v1/receipts")).receipts
  .filter((item) => item.action === "deployment.stop" && item.runId === null).reverse();

describe("fi-sec 1: a read does not authorize a resume (two servers, one SQLite file)", () => {
  it("B's emergency stop over A's plain stop holds when a reader GETs A and A resumes with no version", async () => {
    const { storeB, a, b } = await servers();
    await post(a, "stop", { reason: "maintenance" });
    const plain = control(storeB)!;
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const emergency = control(storeB)!;
    expect([plain.mode, emergency.mode, emergency.version > plain.version]).toEqual(["stopped", "emergency", true]);
    await get(a); // a deployment:read caller; the operator resuming on A only ever saw A's own plain stop
    const resumed = await answerOf(post(a, "resume"));
    await sleep(10 * SWEEP_MS); // B's sweep ticks observe whatever the resume wrote
    const row = control(storeB);
    expect({
      resume: resumed,
      row: { mode: row?.mode, version: row?.version },
      startOnB: await start(b),
      stopOnB: (await get(b)).stopped?.cancelInFlight ?? null
    }).toEqual({
      resume: "409 invalid_request",
      row: { mode: "emergency", version: emergency.version },
      startOnB: "deployment_stopped 503",
      stopOnB: true
    });
  }, CASE_MS);

  it("a GET on A after B's emergency stop over A's plain stop reports the row's emergency stop and its version", async () => {
    const { storeB, a, b } = await servers();
    await post(a, "stop", { reason: "maintenance" });
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const emergency = control(storeB)!;
    const seen = await get(a);
    expect({ cancelInFlight: seen.stopped?.cancelInFlight, reason: seen.stopped?.reason, version: seen.version })
      .toEqual({ cancelInFlight: true, reason: "incident", version: emergency.version });
  }, CASE_MS);

  it("a resume on A carrying the version its GET reported lifts the emergency stop on every server", async () => {
    const { storeB, a, b } = await servers();
    await post(a, "stop", { reason: "maintenance" });
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const seen = await get(a);
    expect(await answerOf(post(a, "resume", { version: seen.version }))).toBe("ok");
    expect(control(storeB)).toMatchObject({ mode: "running" });
    await vi.waitFor(async () => expect((await get(b)).stopped).toBeNull(), { timeout: BOUND_MS, interval: 10 });
    expect(["queued", "starting", "running"]).toContain(await start(b));
  }, CASE_MS);
});

describe("fi-sec 3: a re-stop with cancelInFlight on a server holding a plain stop escalates (two servers, one SQLite file)", () => {
  it("B holds a plain stop with a run in flight: a re-stop on B with cancelInFlight cancels it at a new emergency version", async () => {
    const { storeB, b } = await servers();
    const runId = await running(b, storeB);
    await post(b, "stop", { reason: "maintenance" });
    const plain = control(storeB)!;
    expect([plain.mode, storeB.index.get(runId)?.status]).toEqual(["stopped", "running"]);
    const answer = await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const status = await settled(storeB, runId);
    const row = control(storeB);
    const receipts = await stopReceipts(b);
    expect({
      answer: answer.stopped?.cancelInFlight,
      row: { mode: row?.mode, newVersion: (row?.version ?? 0) > plain.version },
      run: status,
      receipt: receipts.at(-1)?.detail
    }).toEqual({
      answer: true,
      row: { mode: "emergency", newVersion: true },
      run: "cancelled",
      receipt: expect.objectContaining({ cancelInFlight: true, reason: "incident" })
    });
  }, CASE_MS);

  it("A holds a plain stop while B runs: a re-stop on A with cancelInFlight cancels B's run at a new emergency version", async () => {
    const { storeB, a, b } = await servers();
    const runId = await running(b, storeB);
    await post(a, "stop", { reason: "maintenance" });
    const plain = control(storeB)!;
    expect([plain.mode, storeB.index.get(runId)?.status]).toEqual(["stopped", "running"]);
    const answer = await post(a, "stop", { reason: "incident", cancelInFlight: true });
    const status = await settled(storeB, runId);
    const row = control(storeB);
    const receipts = await stopReceipts(a);
    expect({
      answer: answer.stopped?.cancelInFlight,
      row: { mode: row?.mode, newVersion: (row?.version ?? 0) > plain.version },
      run: status,
      receipt: receipts.at(-1)?.detail
    }).toEqual({
      answer: true,
      row: { mode: "emergency", newVersion: true },
      run: "cancelled",
      receipt: expect.objectContaining({ cancelInFlight: true, reason: "incident" })
    });
  }, CASE_MS);

  it("a plain re-stop over a plain stop keeps the row version and the run in flight", async () => {
    const { storeB, b } = await servers();
    const runId = await running(b, storeB);
    await post(b, "stop", { reason: "maintenance" });
    const plain = control(storeB)!;
    const answer = await post(b, "stop", { reason: "maintenance again" });
    await sleep(5 * SWEEP_MS);
    expect({ answer: answer.stopped?.cancelInFlight, row: control(storeB)?.version, run: storeB.index.get(runId)?.status })
      .toEqual({ answer: false, row: plain.version, run: "running" });
  }, CASE_MS);
});
