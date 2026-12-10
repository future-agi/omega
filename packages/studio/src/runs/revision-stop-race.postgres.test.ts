// Adversarial: a deployment stop races run starts across two Studio servers sharing one Postgres schema (runs and revision
// ledger), each with its own SQLite file, wired as the agent server wires them. Revision overlap is on; A holds generation 1
// and drains, B is elected generation 2 before any stop, so B admits runs. A Postgres ledger has no synchronous read: admission
// refuses on the control row last observed (read in withAdmission, at bind, on each 20 ms sweep tick, by the stop GET). The
// guarantee under attack: once a stop POST has returned and one sweep interval (plus margin) has passed, no run on any server is
// running or later becomes running under an emergency stop; every start ends cancelled or was refused deployment_stopped 503; the
// row ends stopped (emergency when one was asked). Interleavings timing cannot pin are forced by a hook on StudioDeploymentStop
// or by a slower ledger read (database latency), never by touching a server's code. The model is a function model only a
// cancel ends; no provider is called. Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioEntryRunRequest } from "@omega/studio-protocol";
import { StudioDeploymentStop } from "../deployment-stop.js";
import { reconcileStudioStopCancellations } from "../deployment-stop-effects.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { DeploymentControlMode } from "../store/revision-control.js";
import { openPostgresRevisionLedger } from "../store/revision-ledger.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { closeRevisionStopPostgresServer, runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";
import { StudioRunScheduler } from "./schedule.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const DEPLOYMENT = "stop-race-deployment";
const SWEEP_MS = 20;
/** The documented bound: one sweep interval, plus a generous margin for a database on a loaded host. */
const BOUND_MS = SWEEP_MS + 3_000;
/** After the bound, how long the cases keep watching that nothing becomes running. */
const WATCH_MS = 400;
const CASE_MS = 60_000;
const STARTS = 20;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
function fixture() {
  const model = functionModel({ id: "stop-race-gated", respond: () => new Promise<string>(() => undefined) });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await runRevisionStopPostgresCleanups(cleanups);
});
function cleanup(): Promise<void> { return runRevisionStopPostgresCleanups(cleanups); }

type Ledger = Awaited<ReturnType<typeof openPostgresRevisionLedger>>;
interface Server { readonly store: StudioDevStore; readonly ledger: Ledger; readonly handle: StudioServerHandle; readonly client: StudioClient; close(): Promise<void> }

let serial = 0;
/** One deployment on a fresh schema (dropped after the case): A elected at generation 1, then B elected at generation 2. */
async function deployment(beforeB?: (ledger: Ledger) => void, sweepB = SWEEP_MS) {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  serial += 1;
  const schema = `omega_stop_race_${String(process.pid)}_${String(serial)}`;
  await dropPostgresStudioRunStoreSchema(url!, schema);
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-race-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const serve = async (name: string, runtime: RuntimeIdentity, before?: (ledger: Ledger) => Promise<void>, sweep = SWEEP_MS): Promise<Server> => {
    const external = await openStudioRunStoreUrl(url!, { schema });
    let ledger: Ledger;
    try { ledger = await openPostgresRevisionLedger(url!, { schema }); } catch (error) { await external.close(); throw error; }
    let store: StudioDevStore;
    try {
      store = await StudioDevStore.open({
        location: path.join(dir, `${name}.sqlite`), runs: external.runs,
        runStore: {
          index: external.store.index, events: external.store.events, threads: external.store.threads, idempotency: external.store.idempotency,
          writeKeys: external.store.writeKeys, notices: external.store.notices, runProjects: external.store.runProjects, chatStarts: external.store.chatStarts,
          graphs: external.store.graphs, lineage: external.store.lineage, forks: external.store.forks, interrupts: external.store.interrupts,
          deletion: external.store.deletion, crons: (cronOptions) => external.store.crons(cronOptions), policies: external.store.policies,
          retention: external.store.retention, evaluations: external.store.evaluations, close: () => external.close(), revisionLedger: ledger
        }
      });
    } catch (error) { await Promise.allSettled([external.close(), ledger.close()]); throw error; }
    let handle: StudioServerHandle;
    try {
      await before?.(ledger);
      handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: sweep });
    } catch (error) { await closeRevisionStopPostgresServer(store, external, ledger).catch(() => undefined); throw error; }
    let closed: Promise<void> | undefined;
    const close = () => closed ??= closeRevisionStopPostgresServer(store, external, ledger, handle);
    cleanups.push(close);
    return { store, ledger, handle, client: new StudioClient({ baseUrl: handle.url, token: handle.token }), close };
  };
  const a = await serve("a", one, async (ledger) => {
    await ledger.ownership.register(one, 300_000);
    expect(await ledger.ownership.activate(one, 0, 1)).toBe(1);
  });
  const b = await serve("b", two, async (ledger) => { beforeB?.(ledger); }, sweepB);
  await b.ledger.ownership.register(two, 300_000);
  expect(await b.ledger.ownership.activate(two, 1, 1)).toBe(2);
  return { a, b };
}

const status = async (server: Server, runId: string) => (await server.store.runStore.index.get(runId))?.status;
const post = (server: Server, route: string, body: Record<string, unknown> = {}) => server.client.send("POST", `/studio/v1/deployment/${route}`, body);
const row = (server: Server) => server.ledger.readDeploymentControl(DEPLOYMENT);
/** Writes the row as a peer's publish does: one compare-and-set at the version read, under that peer's lease. */
async function writeRow(server: Server, runtime: RuntimeIdentity, mode: DeploymentControlMode): Promise<void> {
  const expectedVersion = (await row(server))?.version ?? 0;
  expect(await server.ledger.writeDeploymentControl({ deploymentId: DEPLOYMENT, runtime, expectedVersion, mode, actor: "racer", reason: "race" })).toMatchObject({ written: true });
}
type Outcome = { readonly runId: string; readonly status: string } | { readonly code: string; readonly httpStatus: number };
const start = (server: Server, body: StudioEntryRunRequest = { input: "work" }): Promise<Outcome> => server.client.run(body, { background: true })
  .then((run) => ({ runId: run.id, status: String(run.status) }), (error: unknown) => ({
    code: String((error as { code?: unknown }).code ?? error), httpStatus: Number((error as { status?: unknown }).status ?? 0)
  }));
const accepted = (outcomes: readonly Outcome[]) => outcomes.flatMap((outcome) => "runId" in outcome ? [outcome.runId] : []);
const refused = { code: "deployment_stopped", httpStatus: 503 };
const live = new Set(["starting", "running"]);
const liveRuns = async (server: Server) => (await server.store.runStore.index.list()).filter((run) => live.has(run.status)).map((run) => `${run.id}:${run.status}`);
async function nothingBecomesLive(server: Server): Promise<void> {
  const until = Date.now() + WATCH_MS;
  while (Date.now() < until) {
    expect(await liveRuns(server)).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, SWEEP_MS));
  }
}
/** The stop's post-conditions: within the bound every accepted run is cancelled; refusals are deployment_stopped 503. */
async function settledUnderEmergency(b: Server, outcomes: readonly Outcome[]): Promise<void> {
  for (const outcome of outcomes) if (!("runId" in outcome)) expect(outcome).toEqual(refused);
  await vi.waitFor(async () => {
    for (const runId of accepted(outcomes)) expect([runId, await status(b, runId)]).toEqual([runId, "cancelled"]);
    expect(await liveRuns(b)).toEqual([]);
  }, { timeout: BOUND_MS, interval: SWEEP_MS });
  await nothingBecomesLive(b);
  expect(await row(b)).toMatchObject({ mode: "emergency" });
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(url === undefined || url === "")("a deployment stop racing run starts (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("20 concurrent starts on B interleaved with an emergency stop on A: each ends cancelled or refused", async () => {
    const { a, b } = await deployment();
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
    await settledUnderEmergency(b, outcomes);
    expect(answer).toBe("ok");
    expect(await start(b)).toEqual(refused);
  }, CASE_MS);

  it("a start on B with a live lease is refused when B observes an emergency before the run is created", async () => {
    const { a, b } = await deployment();
    const stop = b.handle.deploymentStop;
    const withAdmission = stop.withAdmission.bind(stop);
    const crossStop = vi.fn(async () => {
      await writeRow(a, one, "emergency");
      await stop.refresh();
    });
    vi.spyOn(stop, "withAdmission").mockImplementation((handler) => withAdmission(async () => {
      // Postgres has no synchronous row read, so refresh after acquiring the lease and before entering the handler.
      await crossStop();
      return handler();
    }));
    expect(await start(b)).toEqual(refused);
    expect(crossStop).toHaveBeenCalledTimes(1);
    expect(await b.store.runStore.index.list()).toEqual([]);
  }, CASE_MS);

  it("queued runs on B whose due time hits during an emergency stop never run", async () => {
    const { a, b } = await deployment();
    const outcomes = await Promise.all(Array.from({ length: STARTS }, (_, index) => start(b, { input: `later ${String(index)}`, afterSeconds: 1 })));
    for (const outcome of outcomes) expect(outcome).toMatchObject({ status: "queued" });
    await sleep(950);
    await post(a, "stop", { reason: "incident", cancelInFlight: true });
    await settledUnderEmergency(b, outcomes);
  }, CASE_MS);

  it("a plain stop on A then immediate starts on B (no sweep tick between) are refused", async () => {
    const { a, b } = await deployment();
    await post(a, "stop", { reason: "maintenance" });
    const outcomes = await Promise.all(Array.from({ length: STARTS }, (_, index) => start(b, { input: `after ${String(index)}` })));
    for (const outcome of outcomes) expect(outcome).toEqual(refused);
  }, CASE_MS);

  it("a row write then an immediate start on B in the same turn (before any read of it) is refused", async () => {
    const { a, b } = await deployment();
    for (let iteration = 0; iteration < 10; iteration++) {
      await writeRow(a, one, "stopped");
      expect(await start(b, { input: `after ${String(iteration)}` })).toEqual(refused);
      await writeRow(a, one, "running");
      // Lifted: B admits again (its next admission reads the lifted row).
      const admitted = await start(b, { input: `lifted ${String(iteration)}`, afterSeconds: 3600 });
      expect(admitted).toMatchObject({ status: "queued" });
    }
  }, CASE_MS);

  it("a queued run on B falling due before B observes a plain stop's row write does not run (slow ledger reads on B)", async () => {
    // B's ledger answers every control-row read 500 ms late, as a loaded database would; nothing else about B changes.
    const { a, b } = await deployment((ledger) => {
      const read = ledger.readDeploymentControl.bind(ledger);
      vi.spyOn(ledger, "readDeploymentControl").mockImplementation(async (deploymentId) => { const control = await read(deploymentId); await sleep(500); return control; });
    });
    const outcome = await start(b, { input: "later", afterSeconds: 1 });
    expect(outcome).toMatchObject({ status: "queued" });
    const runId = (outcome as { runId: string }).runId;
    await sleep(750);
    await post(a, "stop", { reason: "maintenance" });
    expect(await row(a)).toMatchObject({ mode: "stopped" });
    expect(await status(b, runId)).toBe("queued"); // not yet due when the stop answered
    // From the stop's answer plus the bound (and the read latency): the run has not started on B.
    const until = Date.now() + BOUND_MS + 500;
    const seen = new Set<string>();
    while (Date.now() < until) { seen.add(String(await status(b, runId))); await sleep(SWEEP_MS); }
    expect([...seen].filter((value) => !["queued", "cancelled"].includes(value))).toEqual([]);
  }, CASE_MS);

  it("a delayed run reads the plain stop before its server's next sweep", async () => {
    const { a, b } = await deployment(undefined, CASE_MS);
    await reconcileStudioStopCancellations(b.handle.deploymentStop); // Join any control read from startup.
    const enqueue = vi.spyOn(StudioRunScheduler.prototype, "enqueue");
    const observeSweep = vi.spyOn(b.handle.deploymentStop, "observeShared");
    // Hold the queue clock while the HTTP stop and Postgres commit complete; timer callbacks use real time.
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const outcome = await start(b, { input: "later", afterSeconds: 1 });
    expect(outcome).toMatchObject({ status: "queued" });
    const runId = (outcome as { runId: string }).runId;
    const scheduler = enqueue.mock.contexts[0]!;
    const due = enqueue.mock.calls[0]![0].startAfter!;
    expect(due).toBeGreaterThan(Date.now());

    await post(a, "stop", { reason: "maintenance" });
    expect(await row(a)).toMatchObject({ mode: "stopped" });
    expect(await status(b, runId)).toBe("queued");

    const read = vi.spyOn(b.ledger, "readDeploymentControl");
    clock.mockReturnValue(due);
    scheduler.wake();
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalled();
      expect(scheduler.isStarting(runId)).toBe(false);
    }, { timeout: BOUND_MS, interval: SWEEP_MS });
    expect(observeSweep).not.toHaveBeenCalled();
    expect(await status(b, runId)).toBe("queued");
    expect(await b.store.runStore.events.count(runId)).toBe(0);
  }, CASE_MS);

  it("a stale resume on B does not lift a newer emergency stop A wrote", async () => {
    const { a, b } = await deployment();
    await post(a, "stop", { reason: "first", cancelInFlight: true });
    const seen = await b.client.send<{ version?: number }>("GET", "/studio/v1/deployment/stop"); // B has seen the first stop
    await post(a, "resume");
    await post(a, "stop", { reason: "second", cancelInFlight: true });
    await expect(post(b, "resume", { version: seen.version })).rejects.toMatchObject({ status: 409 });
    expect(await row(a)).toMatchObject({ mode: "emergency", reason: "second" });
    expect(await start(b)).toEqual(refused);
  }, CASE_MS);

  it("a resume on B racing A's resume-and-stop never leaves the row running", async () => {
    for (let iteration = 0; iteration < 3; iteration++) {
      const { a, b } = await deployment();
      await post(a, "stop", { reason: "first", cancelInFlight: true });
      const seen = await b.client.send<{ version?: number }>("GET", "/studio/v1/deployment/stop");
      const chain = (async () => { await post(a, "resume").catch(() => undefined); await post(a, "stop", { reason: "second", cancelInFlight: true }); })();
      const resumed = post(b, "resume", { version: seen.version }).then(() => "ok", (error: unknown) => String((error as { status?: unknown }).status));
      await chain;
      expect(["ok", "409"]).toContain(await resumed);
      expect(await row(a)).toMatchObject({ mode: "emergency" });
      await cleanup();
    }
  }, CASE_MS);

  it("a resume lifts only the stop it saw: a later stop from B, folded into A's row version, still holds", async () => {
    const { a, b } = await deployment();
    await post(a, "stop", { reason: "A's stop" });
    await post(b, "stop", { reason: "B's own stop, issued later" });
    await post(a, "resume").catch(() => undefined);
    expect(await row(a)).toMatchObject({ mode: "stopped" });
    expect(await start(b)).toEqual(refused);
  }, CASE_MS);

  it("concurrent emergency stops on A and B leave the row emergency and every run cancelled", async () => {
    for (let iteration = 0; iteration < 3; iteration++) {
      const { a, b } = await deployment();
      const outcomes = await Promise.all(Array.from({ length: 4 }, () => start(b)));
      await Promise.all([post(a, "stop", { reason: "A", cancelInFlight: true }), post(b, "stop", { reason: "B", cancelInFlight: true })]);
      await settledUnderEmergency(b, outcomes);
      await cleanup();
    }
  }, CASE_MS);

  it("a plain stop on B after A's emergency stop does not downgrade the row", async () => {
    const { a, b } = await deployment();
    await post(a, "stop", { reason: "incident", cancelInFlight: true });
    await post(b, "stop", { reason: "maintenance" });
    expect(await row(a)).toMatchObject({ mode: "emergency" });
  }, CASE_MS);

  it("a plain stop on B landing right after A's emergency publish (before B's sweep observes it) still cancels B's runs", async () => {
    const { a, b } = await deployment();
    const outcomes = await Promise.all(Array.from({ length: 4 }, () => start(b)));
    await vi.waitFor(async () => { for (const runId of accepted(outcomes)) expect(await status(b, runId)).toBe("running"); }, { timeout: 5_000, interval: 10 });
    // The two routes' own calls: A's emergency publishes, and B's plain stop follows the moment the row reads emergency,
    // before B's sweep tick has cancelled anything, as two POSTs arriving together would.
    const stopA = a.handle.deploymentStop.stop({ by: "operator-a", reason: "incident", cancelInFlight: true });
    while ((await row(b))?.mode !== "emergency") await new Promise((resolve) => setImmediate(resolve));
    await b.handle.deploymentStop.stop({ by: "operator-b", reason: "maintenance" });
    expect.soft(await row(b)).toMatchObject({ mode: "emergency" });
    await vi.waitFor(async () => {
      for (const runId of accepted(outcomes)) expect([runId, await status(b, runId)]).toEqual([runId, "cancelled"]);
    }, { timeout: BOUND_MS, interval: SWEEP_MS });
    await stopA;
  }, CASE_MS);
});
