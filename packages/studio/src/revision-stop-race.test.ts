// Adversarial: a deployment stop races run starts across two Studio servers on one SQLite file. Revision overlap is on; A
// holds generation 1 and drains, B is elected generation 2 before any stop (a cutover is refused while stopped), so B is the
// server that admits runs. The guarantee under attack: once a stop POST has returned and one sweep interval (plus margin) has
// passed, no run on any server is running or later becomes running under an emergency stop; every start either ends cancelled
// or was refused with deployment_stopped 503; and the shared row ends stopped (emergency when one was asked). Interleavings that
// plain timing cannot pin are forced by a hook on StudioDeploymentStop (the row is written right after an admission or a queued
// run's gate passes), never by touching a server's code. The model is a function model only a cancel ends; no provider is called.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioEntryRunRequest } from "@omega/studio-protocol";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { startStudioServer, type StudioServerHandle } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { readDeploymentControl, writeDeploymentControl, type DeploymentControlMode } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const DEPLOYMENT = "race-deployment";
const SWEEP_MS = 20;
/** The documented bound: one sweep interval, plus a generous margin for a loaded test host. */
const BOUND_MS = SWEEP_MS + 2_000;
/** After the bound, how long the cases keep watching that nothing becomes running. */
const WATCH_MS = 400;
const CASE_MS = 30_000;
const STARTS = 20;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
function fixture() {
  const model = functionModel({ id: "race-gated", respond: () => new Promise<string>(() => undefined) });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}
function once(close: () => void | Promise<void>): () => Promise<void> {
  let done: Promise<void> | undefined;
  return () => (done ??= Promise.resolve().then(close));
}
async function servers() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-race-"));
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
    return { handle, client: new StudioClient({ baseUrl: handle.url, token: handle.token }) };
  };
  const storeA = await open(1), storeB = await open(2);
  storeA.revisionOwnership.register(one, 300_000);
  expect(storeA.revisionOwnership.activate(one, 0, 1)).toBe(1);
  const servedA = await serve(storeA, one), servedB = await serve(storeB, two);
  storeB.revisionOwnership.register(two, 300_000);
  expect(storeB.revisionOwnership.activate(two, 1, 1)).toBe(2);
  return { storeA, storeB, a: servedA.client, b: servedB.client, handleA: servedA.handle, handleB: servedB.handle };
}
type Servers = Awaited<ReturnType<typeof servers>>;
const post = (client: StudioClient, route: string, body: Record<string, unknown> = {}) => client.send("POST", `/studio/v1/deployment/${route}`, body);
const control = (store: StudioDevStore) => readDeploymentControl(store.sqlite, DEPLOYMENT);
/** Writes the row as a peer's publish does: one compare-and-set at the version read, under that peer's lease. */
function writeRow(store: StudioDevStore, runtime: RuntimeIdentity, mode: DeploymentControlMode, actor = "racer"): void {
  const expectedVersion = control(store)?.version ?? 0;
  expect(writeDeploymentControl(store.sqlite, { deploymentId: DEPLOYMENT, runtime, expectedVersion, mode, actor, reason: "race" })).toMatchObject({ written: true });
}
type Outcome = { readonly runId: string; readonly status: string } | { readonly code: string; readonly httpStatus: number };
const start = (client: StudioClient, body: StudioEntryRunRequest = { input: "work" }): Promise<Outcome> => client.run(body, { background: true })
  .then((run) => ({ runId: run.id, status: String(run.status) }), (error: unknown) => ({
    code: String((error as { code?: unknown }).code ?? error), httpStatus: Number((error as { status?: unknown }).status ?? 0)
  }));
const accepted = (outcomes: readonly Outcome[]) => outcomes.flatMap((outcome) => "runId" in outcome ? [outcome.runId] : []);
const live = new Set(["starting", "running"]);
/** Every run in the shared store that is starting or running (both servers read the same file). */
const liveRuns = (store: StudioDevStore) => store.index.list().filter((run) => live.has(run.status)).map((run) => `${run.id}:${run.status}`);
/** From now until WATCH_MS later, no run of the shared store is starting or running. */
async function nothingBecomesLive(store: StudioDevStore): Promise<void> {
  const until = Date.now() + WATCH_MS;
  while (Date.now() < until) {
    expect(liveRuns(store)).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
/** The stop's post-conditions: within the bound every accepted run is cancelled; refusals are deployment_stopped 503. */
async function settledUnderEmergency(servers: Servers, outcomes: readonly Outcome[]): Promise<void> {
  const { storeB } = servers;
  for (const outcome of outcomes) if (!("runId" in outcome)) expect(outcome).toEqual({ code: "deployment_stopped", httpStatus: 503 });
  await vi.waitFor(() => {
    for (const runId of accepted(outcomes)) expect([runId, storeB.index.get(runId)?.status]).toEqual([runId, "cancelled"]);
    expect(liveRuns(storeB)).toEqual([]);
  }, { timeout: BOUND_MS, interval: 5 });
  await nothingBecomesLive(storeB);
  expect(control(storeB)).toMatchObject({ mode: "emergency" });
}

describe("a deployment stop racing run starts (two servers, one SQLite file)", () => {
  it("20 concurrent starts on B interleaved with an emergency stop on A: each ends cancelled or refused", async () => {
    const servers_ = await servers();
    const { a, b } = servers_;
    const starts: Array<Promise<Outcome>> = [];
    let stop: Promise<unknown> | undefined;
    for (let index = 0; index < STARTS; index++) {
      if (index === STARTS / 2) stop = post(a, "stop", { reason: "incident", cancelInFlight: true });
      starts.push(start(b, { input: `work ${String(index)}` }));
      if (index % 4 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    const outcomes = await Promise.all(starts);
    // The stop's own answer is checked last, so a failed answer does not hide whether the stop still reached every run.
    const answer = await stop!.then(() => "ok", (error: unknown) => String((error as { message?: unknown }).message ?? error));
    await settledUnderEmergency(servers_, outcomes);
    expect(answer).toBe("ok");
    // Starts after the stop answered are refused on both servers.
    expect(await start(b)).toEqual({ code: "deployment_stopped", httpStatus: 503 });
  }, CASE_MS);

  it("a start on B with a live lease is refused when A writes an emergency before the run is created", async () => {
    const { storeA, storeB, b, handleB } = await servers();
    const admit = StudioDeploymentStop.prototype.admit;
    let armed = true;
    vi.spyOn(StudioDeploymentStop.prototype, "admit").mockImplementation(function (this: StudioDeploymentStop) {
      const release = admit.call(this);
      // The initial admission passed, but the run has not been created.
      if (armed && this === handleB.deploymentStop) { armed = false; writeRow(storeA, one, "emergency"); }
      return release;
    });
    expect(await start(b)).toEqual({ code: "deployment_stopped", httpStatus: 503 });
    expect(armed).toBe(false);
    expect(storeB.index.list()).toEqual([]);
  }, CASE_MS);

  it("queued runs on B whose due time hits during an emergency stop never run", async () => {
    const servers_ = await servers();
    const { a, b } = servers_;
    const outcomes = await Promise.all(Array.from({ length: STARTS }, (_, index) => start(b, { input: `later ${String(index)}`, afterSeconds: 1 })));
    for (const outcome of outcomes) expect(outcome).toMatchObject({ status: "queued" });
    // Stop as the runs fall due.
    await new Promise((resolve) => setTimeout(resolve, 950));
    await post(a, "stop", { reason: "incident", cancelInFlight: true });
    await settledUnderEmergency(servers_, outcomes);
  }, CASE_MS);

  it("a queued run on B whose gate passed just before a plain stop's row write does not run", async () => {
    const { storeA, storeB, b, handleB } = await servers();
    const assertRunning = StudioDeploymentStop.prototype.assertRunning;
    let armed = false;
    vi.spyOn(StudioDeploymentStop.prototype, "assertRunning").mockImplementation(function (this: StudioDeploymentStop, admitted?: boolean) {
      assertRunning.call(this, admitted);
      // The scheduler's own gate for a due queued run has passed: A's plain stop lands now.
      if (armed && this === handleB.deploymentStop && (new Error().stack ?? "").includes("startQueued")) { armed = false; writeRow(storeA, one, "stopped"); }
    });
    const outcome = await start(b, { input: "later", afterSeconds: 1 });
    expect(outcome).toMatchObject({ status: "queued" });
    armed = true;
    const runId = (outcome as { runId: string }).runId;
    await vi.waitFor(() => expect(armed).toBe(false), { timeout: 4_000, interval: 5 });
    expect(control(storeB)).toMatchObject({ mode: "stopped" });
    // The stop has been written: from here plus the bound, the run is not running (queued or cancelled only).
    await new Promise((resolve) => setTimeout(resolve, BOUND_MS));
    expect(["queued", "cancelled"]).toContain(storeB.index.get(runId)?.status);
  }, CASE_MS);

  it("a plain stop on A then an immediate start on B (no sweep tick between) is refused", async () => {
    const { a, b } = await servers();
    const starts: Array<Promise<Outcome>> = [];
    await post(a, "stop", { reason: "maintenance" });
    for (let index = 0; index < STARTS; index++) starts.push(start(b, { input: `after ${String(index)}` }));
    for (const outcome of await Promise.all(starts)) expect(outcome).toEqual({ code: "deployment_stopped", httpStatus: 503 });
  }, CASE_MS);

  it("a stale resume on B does not lift a newer emergency stop A wrote", async () => {
    const { storeA, storeB, a, b } = await servers();
    await post(a, "stop", { reason: "first", cancelInFlight: true });
    const seen = await b.send<{ version?: number }>("GET", "/studio/v1/deployment/stop"); // B has seen the first stop
    await post(a, "resume");
    await post(a, "stop", { reason: "second", cancelInFlight: true });
    await expect(post(b, "resume", { version: seen.version })).rejects.toMatchObject({ status: 409 });
    expect(control(storeA)).toMatchObject({ mode: "emergency", reason: "second" });
    expect(await start(b)).toEqual({ code: "deployment_stopped", httpStatus: 503 });
    void storeB;
  }, CASE_MS);

  it("a resume on B racing A's resume-and-stop never leaves the row running", async () => {
    for (let iteration = 0; iteration < 5; iteration++) {
      const { storeA, a, b } = await servers();
      await post(a, "stop", { reason: "first", cancelInFlight: true });
      const seen = await b.send<{ version?: number }>("GET", "/studio/v1/deployment/stop");
      const chain = (async () => { await post(a, "resume").catch(() => undefined); await post(a, "stop", { reason: "second", cancelInFlight: true }); })();
      const resumed = post(b, "resume", { version: seen.version }).then(() => "ok", (error: unknown) => String((error as { status?: unknown }).status));
      await chain;
      expect(["ok", "409"]).toContain(await resumed);
      expect(control(storeA)).toMatchObject({ mode: "emergency" });
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    }
  }, CASE_MS);

  it("a resume lifts only the stop it saw: a later stop from B, folded into A's row version, still holds", async () => {
    const { storeA, a, b } = await servers();
    await post(a, "stop", { reason: "A's stop" });
    const before = control(storeA)!.version;
    await post(b, "stop", { reason: "B's own stop, issued later" });
    // A resumes what it saw. B's stop was issued after A's; nothing A read reflects it.
    await post(a, "resume").catch(() => undefined);
    expect([before, control(storeA)?.mode]).toEqual([before, "stopped"]);
    expect(await start(b)).toEqual({ code: "deployment_stopped", httpStatus: 503 });
  }, CASE_MS);

  it("concurrent emergency stops on A and B leave the row emergency and every run cancelled", async () => {
    for (let iteration = 0; iteration < 5; iteration++) {
      const servers_ = await servers();
      const { a, b } = servers_;
      const outcomes = await Promise.all(Array.from({ length: 4 }, () => start(b)));
      await Promise.all([post(a, "stop", { reason: "A", cancelInFlight: true }), post(b, "stop", { reason: "B", cancelInFlight: true })]);
      await settledUnderEmergency(servers_, outcomes);
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    }
  }, CASE_MS);

  it("a plain stop on B after A's emergency stop does not downgrade the row", async () => {
    const { storeA, a, b } = await servers();
    await post(a, "stop", { reason: "incident", cancelInFlight: true });
    await post(b, "stop", { reason: "maintenance" });
    expect(control(storeA)).toMatchObject({ mode: "emergency" });
  }, CASE_MS);

  it("a plain stop on B landing right after A's emergency publish (before B's sweep tick) still cancels B's runs", async () => {
    const { storeB, b, handleA, handleB } = await servers();
    const outcomes = await Promise.all(Array.from({ length: 4 }, () => start(b)));
    await vi.waitFor(() => { for (const runId of accepted(outcomes)) expect(storeB.index.get(runId)?.status).toBe("running"); }, { timeout: 4_000, interval: 5 });
    // The two routes' own calls, started in one turn: A's emergency publishes first, B's plain stop publishes after it, and
    // both land before B's next sweep tick (a timer), as two POSTs arriving together on a busy host would.
    const stopA = handleA.deploymentStop.stop({ by: "operator-a", reason: "incident", cancelInFlight: true });
    const stopB = handleB.deploymentStop.stop({ by: "operator-b", reason: "maintenance" });
    await stopB;
    // Once B's stop has answered, the row must still carry the emergency, and within the bound B's runs are cancelled.
    expect.soft(control(storeB)).toMatchObject({ mode: "emergency" });
    await vi.waitFor(() => {
      for (const runId of accepted(outcomes)) expect([runId, storeB.index.get(runId)?.status]).toEqual([runId, "cancelled"]);
    }, { timeout: BOUND_MS, interval: 5 });
    await stopA;
  }, CASE_MS);

  it("a plain stop on B racing A's emergency stop still cancels B's runs within the bound", async () => {
    for (let iteration = 0; iteration < 5; iteration++) {
      const servers_ = await servers();
      const { a, b } = servers_;
      const outcomes = await Promise.all(Array.from({ length: 4 }, () => start(b)));
      await vi.waitFor(() => { for (const runId of accepted(outcomes)) expect(servers_.storeB.index.get(runId)?.status).toBe("running"); }, { timeout: 4_000, interval: 5 });
      await Promise.all([post(a, "stop", { reason: "A", cancelInFlight: true }), post(b, "stop", { reason: "B" })]);
      await vi.waitFor(() => {
        for (const runId of accepted(outcomes)) expect([runId, servers_.storeB.index.get(runId)?.status]).toEqual([runId, "cancelled"]);
      }, { timeout: BOUND_MS, interval: 5 });
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    }
  }, CASE_MS);
});
