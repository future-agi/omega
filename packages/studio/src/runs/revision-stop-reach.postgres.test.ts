// A deployment stop on a Postgres run store reaches every server of the deployment through the shared control row. Two
// real Studio servers, each with its own SQLite file, share one Postgres schema for their runs and their revision ledger
// (the agent server's own wiring: openStudioRunStoreUrl and openPostgresRevisionLedger on one URL). Revision overlap is on;
// A holds generation 1 and B is elected generation 2 before any stop (a cutover is refused while stopped); the three-server
// cases add C, elected generation 3 after B. Each server
// sweeps every 20 ms, so "one sweep interval" is short here. A draining runtime takes no new run (its ownership refuses it), so
// "runs on every server" means the stop refuses none: the admitted runtime starts one and the draining one is refused for ownership only. The model is a function model that a cancel alone ends; no
// provider is called. Runs only when OMEGA_TEST_POSTGRES_URL names a database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openPostgresRevisionLedger } from "../store/revision-ledger.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { closeRevisionStopPostgresServer, runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const DEPLOYMENT = "stop-reach-deployment";
const SWEEP_MS = 20;
/** The bound the cases allow for "within one sweep interval": many intervals, so a slow database does not make a case flaky. */
const REACH_MS = 3_000;
/** Per case: schema setup and two servers on a loaded host take most of it; the reach checks above are the bound. */
const CASE_MS = 30_000;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const three: RuntimeIdentity = { ...one, revision: 3, runtimeId: "three", incarnation: "boot-3" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
/** A fixture whose model call does not answer by itself: only a cancel ends the run. */
function fixture() {
  const model = functionModel({ id: "stop-reach-gated", respond: () => new Promise<string>(() => undefined) });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { workflow: gated, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
}

const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await runRevisionStopPostgresCleanups(cleanups);
});

type Ledger = Awaited<ReturnType<typeof openPostgresRevisionLedger>>;
interface Server { readonly store: StudioDevStore; readonly ledger: Ledger; readonly handle: StudioServerHandle; readonly client: StudioClient; close(): Promise<void> }

let serial = 0;
/** One deployment on a fresh schema (dropped after the case): A elected at generation 1 and serving; B serving, not elected. */
async function deployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  serial += 1;
  const schema = `omega_stop_reach_${String(process.pid)}_${String(serial)}`;
  await dropPostgresStudioRunStoreSchema(url!, schema);
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-reach-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  /** A store and a server on this deployment's schema, with its own SQLite file (`name`) and runtime identity. */
  const serve = async (name: string, runtime: RuntimeIdentity, before?: (ledger: Ledger) => Promise<void>): Promise<Server> => {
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
      handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: SWEEP_MS });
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
  const b = await serve("b", two);
  /** B becomes the admitted runtime (generation 2); A drains. */
  const electB = async () => {
    await b.ledger.ownership.register(two, 300_000);
    expect(await b.ledger.ownership.activate(two, 1, 1)).toBe(2);
  };
  /** A third server (C) on the same schema; electC makes it the admitted runtime (generation 3) after B. */
  const addC = async () => {
    const c = await serve("c", three);
    const electC = async () => {
      await c.ledger.ownership.register(three, 300_000);
      expect(await c.ledger.ownership.activate(three, 2, 1)).toBe(3);
    };
    return { c, electC };
  };
  return { a, b, electB, serve, addC };
}

const status = async (server: Server, runId: string) => (await server.store.runStore.index.get(runId))?.status;
async function running(server: Server): Promise<string> {
  const { id: runId } = await server.client.run({ input: "work" }, { background: true });
  await vi.waitFor(async () => expect(await status(server, runId)).toBe("running"), { timeout: 5_000, interval: 10 });
  return runId;
}
const post = (server: Server, route: string, body: Record<string, unknown> = {}) => server.client.send("POST", `/studio/v1/deployment/${route}`, body);
const stopState = async (server: Server) => (await server.client.send("GET", "/studio/v1/deployment/stop")) as { stopped: Record<string, unknown> | null; version?: number };
async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe.skipIf(url === undefined || url === "")("shared-row stop reaches every server (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("an emergency stop cancels the runs of both servers within one sweep interval", async () => {
    const { a, b, electB } = await deployment();
    const runA = await running(a);
    await electB();
    const runB = await running(b);
    await post(a, "stop", { reason: "incident", cancelInFlight: true });
    await vi.waitFor(async () => {
      expect(await status(a, runA)).toBe("cancelled");
      expect(await status(b, runB)).toBe("cancelled");
    }, { timeout: REACH_MS, interval: SWEEP_MS });
    expect(await a.ledger.pendingStopCancellations(DEPLOYMENT)).toEqual([]);
  }, CASE_MS);

  it("a row write with no enrollment cancels a peer's running run within one sweep interval", async () => {
    const { b, electB } = await deployment();
    await electB();
    const runB = await running(b);
    // An emergency written to the shared row by B's own identity, as another process of B's runtime would: no ledger rows.
    const version = (await b.ledger.readDeploymentControl(DEPLOYMENT))?.version ?? 0;
    expect(await b.ledger.writeDeploymentControl({ deploymentId: DEPLOYMENT, runtime: two, expectedVersion: version, mode: "emergency", actor: "operator" }))
      .toMatchObject({ written: true });
    expect(await b.ledger.pendingStopCancellations(DEPLOYMENT)).toEqual([]);
    await vi.waitFor(async () => expect(await status(b, runB)).toBe("cancelled"), { timeout: REACH_MS, interval: SWEEP_MS });
  }, CASE_MS);

  it("every server refuses new runs while stopped and a restarted server still refuses", async () => {
    const { a, b, electB, serve } = await deployment();
    await electB();
    await post(a, "stop", { reason: "maintenance" });
    expect(await b.ledger.readDeploymentControl(DEPLOYMENT)).toMatchObject({ mode: "stopped", reason: "maintenance" });
    for (const server of [a, b]) expect(await refusal(server.client.run({ input: "refused" }, { background: true }))).toMatchObject({ code: "deployment_stopped", status: 503 });
    // B restarts: a new incarnation of B's runtime, a new SQLite file, the same schema.
    await b.close();
    const again: RuntimeIdentity = { ...two, incarnation: "boot-2-again" };
    const restarted = await serve("b-again", again, async (ledger) => { await ledger.ownership.register(again, 300_000); });
    expect(await refusal(restarted.client.run({ input: "refused" }, { background: true }))).toMatchObject({ code: "deployment_stopped", status: 503 });
    // The restarted server reports the shared stop it refuses under.
    expect((await stopState(restarted)).stopped).toMatchObject({ by: expect.any(String), reason: "maintenance", cancelInFlight: false, at: expect.any(String) });
  }, CASE_MS);

  it("a stop lifted from the peer allows runs on every server", async () => {
    const { a, b, electB } = await deployment();
    await electB();
    // B (the admitted runtime) stops; A, draining, has no stop of its own: it reads the shared one, then lifts it.
    await post(b, "stop", { reason: "maintenance" });
    const seen = await stopState(a);
    expect(seen.stopped).toMatchObject({ reason: "maintenance", cancelInFlight: false });
    await post(a, "resume", { version: seen.version });
    expect(await a.ledger.readDeploymentControl(DEPLOYMENT)).toMatchObject({ mode: "running" });
    // B, the stopper, admits again: its next admission reads the lifted row.
    await running(b);
    expect((await stopState(b)).stopped).toBeNull();
    expect((await stopState(a)).stopped).toBeNull();
    // A is draining, so it takes no new run; what refuses it is its ownership, not the stop.
    const refused = await refusal(a.client.run({ input: "draining" }, { background: true }));
    expect(refused.code).not.toBe("deployment_stopped");
    expect(refused.message).toBe("Revision ownership lost");
  }, CASE_MS);

  it("a stop after a peer's lift is published to the shared row again", async () => {
    const { a, b, electB } = await deployment();
    await electB();
    await post(a, "stop", { reason: "first" });
    await post(b, "resume", { version: (await stopState(b)).version });
    const lifted = await a.ledger.readDeploymentControl(DEPLOYMENT);
    expect(lifted).toMatchObject({ mode: "running" });
    await post(a, "stop", { reason: "second" });
    expect(await b.ledger.readDeploymentControl(DEPLOYMENT)).toMatchObject({ mode: "stopped", reason: "second", version: lifted!.version + 1 });
    expect(await refusal(b.client.run({ input: "refused" }, { background: true }))).toMatchObject({ code: "deployment_stopped", status: 503 });
  }, CASE_MS);

  it("(control) the writer's own resume allows runs on every server", async () => {
    const { a, b, electB } = await deployment();
    await electB();
    await post(b, "stop", { reason: "maintenance" });
    expect(await post(b, "resume")).toMatchObject({ stopped: null });
    expect(await a.ledger.readDeploymentControl(DEPLOYMENT)).toMatchObject({ mode: "running" });
    await running(b);
    expect((await stopState(a)).stopped).toBeNull();
    const refused = await refusal(a.client.run({ input: "draining" }, { background: true }));
    expect(refused.code).not.toBe("deployment_stopped");
    expect(refused.message).toBe("Revision ownership lost");
  }, CASE_MS);

  it("three servers: an emergency stop from one cancels the runs of all three within one sweep interval", async () => {
    const { a, b, electB, addC } = await deployment();
    const { c, electC } = await addC();
    const runA = await running(a);
    await electB();
    const runB = await running(b);
    await electC();
    const runC = await running(c);
    // B, draining, writes the stop; A (draining) and C (admitted) only read it from the row.
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const answered = Date.now();
    await vi.waitFor(async () => {
      expect(await status(a, runA)).toBe("cancelled");
      expect(await status(b, runB)).toBe("cancelled");
      expect(await status(c, runC)).toBe("cancelled");
    }, { timeout: REACH_MS, interval: SWEEP_MS });
    expect(Date.now() - answered).toBeLessThanOrEqual(REACH_MS + SWEEP_MS);
  }, CASE_MS);

  it("three servers: all refuse while stopped and a lift from a third server allows runs on every server", async () => {
    const { a, b, electB, addC } = await deployment();
    const { c, electC } = await addC();
    await electB();
    await electC();
    await post(a, "stop", { reason: "maintenance" });
    expect(await c.ledger.readDeploymentControl(DEPLOYMENT)).toMatchObject({ mode: "stopped" });
    for (const server of [a, b, c]) expect(await refusal(server.client.run({ input: "refused" }, { background: true }))).toMatchObject({ code: "deployment_stopped", status: 503 });
    // C neither wrote the stop nor holds a local one: it reads the row and lifts it.
    const seen = await stopState(c);
    expect(seen.stopped).toMatchObject({ reason: "maintenance", cancelInFlight: false });
    expect(await post(c, "resume", { version: seen.version })).toMatchObject({ stopped: null });
    expect(await a.ledger.readDeploymentControl(DEPLOYMENT)).toMatchObject({ mode: "running" });
    // C, the admitted runtime, starts a run; A and B drain, so only their ownership refuses them.
    await running(c);
    for (const server of [a, b]) {
      expect((await stopState(server)).stopped).toBeNull();
      const refused = await refusal(server.client.run({ input: "draining" }, { background: true }));
      expect(refused.code).not.toBe("deployment_stopped");
      expect(refused.message).toBe("Revision ownership lost");
    }
  }, CASE_MS);

  it("a queued run on a peer does not start after a stop", async () => {
    const { a, b, electB } = await deployment();
    await electB();
    const { id: runId, status: accepted } = await b.client.run({ input: "later", afterSeconds: 1 }, { background: true });
    expect(accepted).toBe("queued");
    await post(a, "stop", { reason: "maintenance" });
    // Past the due time and a few sweeps: the run has not started on B (it stays queued, or ends cancelled).
    const deadline = Date.now() + 1_000 + 20 * SWEEP_MS + 500;
    while (Date.now() < deadline) {
      expect(["queued", "cancelled"]).toContain(await status(b, runId));
      await new Promise((resolve) => setTimeout(resolve, SWEEP_MS));
    }
    expect(["queued", "cancelled"]).toContain(await status(b, runId));
  }, CASE_MS);
});
