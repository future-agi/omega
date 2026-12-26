// Adversarial: a deployment stop on a Postgres run store must survive a restart of any server (the stopper, a peer, both),
// keep refusing new work on every server until it is lifted, and let work in again once it is lifted, even when the lift
// happened while a server was down. Each server has its own SQLite file (its own local stop file) and all share one Postgres
// schema for runs and the revision ledger, as the agent server wires them. A restart either keeps the server's SQLite file
// (a restart on the same host) or starts on a fresh one (a replacement host). B (revision 2) is elected generation 2 before
// any stop; a restarted B is a new incarnation that registers and is re-elected (same revision: allowed while stopped). A
// (revision 1) drains. No provider is called: the model only ends by a cancel. Runs only when OMEGA_TEST_POSTGRES_URL names a
// database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openPostgresRevisionLedger } from "../store/revision-ledger.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { closeRevisionStopPostgresServer, runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const DEPLOYMENT = "stop-restart-deployment";
const SWEEP_MS = 20;
/** The stated bound for "within one sweep interval": many intervals, so a slow database does not make a case flaky. */
const REACH_MS = 3_000;
const CASE_MS = 40_000;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
function fixture() {
  const model = functionModel({ id: "stop-restart-gated", respond: () => new Promise<string>(() => undefined) });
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
interface Server {
  readonly name: string; readonly runtime: RuntimeIdentity; readonly store: StudioDevStore; readonly ledger: Ledger;
  readonly handle: StudioServerHandle; readonly client: StudioClient; close(): Promise<void>;
}
interface Boot { readonly elect?: boolean; readonly sweepMs?: number }

let serial = 0;
async function deployment() {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  serial += 1;
  const schema = `omega_stop_restart_${String(process.pid)}_${String(serial)}`;
  await dropPostgresStudioRunStoreSchema(url!, schema);
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-restart-"));
  // A closed server's trace writer can still be finishing a file in the sidecars folder: retry the removal on ENOTEMPTY.
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const stopFile = (name: string) => path.join(dir, `${name}.sqlite.deployment-stop.json`);
  /** A store and a server on this deployment's schema with its own SQLite file (`name`); `boot` registers (and elects). */
  const serve = async (name: string, runtime: RuntimeIdentity, boot?: (ledger: Ledger) => Promise<void>, sweepMs = SWEEP_MS): Promise<Server> => {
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
      await boot?.(ledger);
      handle = await startStudioServer({ fixture: fixture(), devStore: store, runtime, revisionDigest: "sha256:code", orphanSweepIntervalMs: sweepMs });
    } catch (error) { await closeRevisionStopPostgresServer(store, external, ledger).catch(() => undefined); throw error; }
    let closed: Promise<void> | undefined;
    const close = () => closed ??= closeRevisionStopPostgresServer(store, external, ledger, handle);
    cleanups.push(close);
    return { name, runtime, store, ledger, handle, client: new StudioClient({ baseUrl: handle.url, token: handle.token }), close };
  };
  /** The deployment's admission generation: every election in a case goes through enroll or electB. */
  let generation = 0;
  /** Registers runtime and, with `elect`, elects it at the deployment's current generation. */
  const enroll = (runtime: RuntimeIdentity, elect: boolean) => async (ledger: Ledger) => {
    const sequence = await ledger.ownership.register(runtime, 300_000);
    if (elect) generation = await ledger.ownership.activate(runtime, generation, sequence);
  };
  const a = await serve("a", one, enroll(one, true));
  const b = await serve("b", two);
  const electB = async () => {
    await b.ledger.ownership.register(two, 300_000);
    expect(await b.ledger.ownership.activate(two, 1, 1)).toBe(2);
    generation = 2;
  };
  /**
   * Closes a server, then starts a new incarnation of its runtime: on the same SQLite file (a restart on the same host) or,
   * with `fresh`, on a new one (a replacement host with no local stop file).
   */
  const restart = async (server: Server, incarnation: string, options: Boot & { readonly fresh?: boolean } = {}) => {
    await server.close();
    const runtime: RuntimeIdentity = { ...server.runtime, incarnation };
    return await serve(options.fresh === true ? `${server.name}-${incarnation}` : server.name, runtime, enroll(runtime, options.elect === true), options.sweepMs);
  };
  return { a, b, electB, restart, serve, enroll, stopFile };
}

const status = async (server: Server, runId: string) => (await server.store.runStore.index.get(runId))?.status;
async function running(server: Server): Promise<string> {
  const { id: runId } = await server.client.run({ input: "work" }, { background: true });
  await vi.waitFor(async () => expect(await status(server, runId)).toBe("running"), { timeout: 5_000, interval: 10 });
  return runId;
}
const post = (server: Server, route: string, body: Record<string, unknown> = {}) => server.client.send("POST", `/studio/v1/deployment/${route}`, body);
const getStop = async (server: Server) => (await server.client.send("GET", "/studio/v1/deployment/stop")) as { stopped: Record<string, unknown> | null; version?: number };
const control = (server: Server) => server.ledger.readDeploymentControl(DEPLOYMENT);
/** What a new delayed run meets: "queued" when admitted, else the refusal code (a draining server refuses for ownership). */
const admission = (server: Server, input = "probe") => server.client.run({ input, afterSeconds: 3600 }, { background: true })
  .then((run) => run.status as string, (error: unknown) => String((error as { code?: unknown }).code ?? error));
const pending = async (server: Server) => (await server.ledger.pendingStopCancellations(DEPLOYMENT)).length;
const ended = ["cancelled", "interrupted", "failed"];

describe.skipIf(url === undefined || url === "")("a shared-row stop across restarts (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("the stopper restarted on its own file after an emergency stop refuses, reports the stop, and resumes from the restarted incarnation", async () => {
    const { a, b, electB, restart } = await deployment();
    await electB();
    const run = await running(b);
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    await vi.waitFor(async () => expect(await status(a, run)).toBe("cancelled"), { timeout: REACH_MS, interval: SWEEP_MS });
    const restarted = await restart(b, "boot-3", { elect: true });
    expect(await admission(restarted)).toBe("deployment_stopped");
    expect(await admission(a)).toBe("deployment_stopped");
    expect(await control(restarted)).toMatchObject({ mode: "emergency", reason: "incident" });
    expect((await getStop(restarted)).stopped).toMatchObject({ reason: "incident", cancelInFlight: true });
    expect(await post(restarted, "resume")).toMatchObject({ stopped: null });
    expect(await control(restarted)).toMatchObject({ mode: "running" });
    expect(await admission(restarted)).toBe("queued");
    expect(await admission(a)).not.toBe("deployment_stopped");
    expect((await getStop(a)).stopped).toBeNull();
  }, CASE_MS);

  it("a stopper restarted on a fresh SQLite file refuses on its first request, before any sweep tick", async () => {
    const { a, b, electB, restart } = await deployment();
    await electB();
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    // An hour-long sweep interval: only the startup read (and the admission's own read) can carry the stop.
    const restarted = await restart(b, "boot-3", { elect: true, fresh: true, sweepMs: 3_600_000 });
    expect(await admission(restarted)).toBe("deployment_stopped");
    const row = (await control(restarted))!;
    const seen = await getStop(restarted);
    expect(seen.stopped).toEqual({ at: new Date(row.changedAt).toISOString(), by: row.actor, reason: "incident", cancelInFlight: true });
    expect(await admission(a)).toBe("deployment_stopped");
    // A fresh file holds no version of its own: the resume names the one the GET reported.
    expect(await post(restarted, "resume", { version: seen.version })).toMatchObject({ stopped: null });
    expect(await admission(restarted)).toBe("queued");
    expect(await admission(a)).not.toBe("deployment_stopped");
  }, CASE_MS);

  it("a peer restarted on a fresh file while stopped: the runs of its old incarnation end and every obligation settles", async () => {
    const { a, b, electB, restart } = await deployment();
    await electB();
    const run = await running(b);
    await b.close();
    const left = await status(a, run);
    await post(a, "stop", { reason: "incident", cancelInFlight: true });
    const restarted = await restart(b, "boot-3", { elect: true, fresh: true });
    await vi.waitFor(async () => {
      expect(ended, `left by close: ${String(left)}`).toContain(await status(restarted, run));
      expect(await pending(restarted)).toBe(0);
    }, { timeout: REACH_MS, interval: SWEEP_MS });
    expect(await admission(restarted)).toBe("deployment_stopped");
  }, CASE_MS);

  it("a stop lifted by a peer while the stopper was down lets the stopper restarted on its own file admit work", async () => {
    const { a, b, electB, restart, stopFile } = await deployment();
    await electB();
    await post(b, "stop", { reason: "maintenance" });
    await b.close();
    const seen = await getStop(a);
    expect(seen.stopped).toMatchObject({ reason: "maintenance" });
    expect(await post(a, "resume", { version: seen.version })).toMatchObject({ stopped: null });
    expect((JSON.parse(readFileSync(stopFile("b"), "utf8")) as { stopped: unknown }).stopped).toMatchObject({ reason: "maintenance" });
    const restarted = await restart(b, "boot-3", { elect: true });
    expect(await control(restarted)).toMatchObject({ mode: "running" });
    // The row says running: the restarted server follows the row, not a local stop the lift is newer than.
    expect(await admission(restarted)).toBe("queued");
    expect((await getStop(restarted)).stopped).toBeNull();
  }, CASE_MS);

  it("an emergency stop lifted while its server was down: the restarted server cancels no work admitted after the lift", async () => {
    const { a, b, electB, restart, serve, enroll } = await deployment();
    await electB();
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    await b.close();
    expect(await post(a, "resume", { version: (await getStop(a)).version })).toMatchObject({ stopped: null });
    // While B is down, a third runtime (revision 3, its own file) is elected on the lifted deployment and takes work.
    const three: RuntimeIdentity = { ...one, revision: 3, runtimeId: "three", incarnation: "boot-c" };
    const c = await serve("c", three, enroll(three, true));
    const { id: queued, status: accepted } = await c.client.run({ input: "later", afterSeconds: 3600 }, { background: true });
    expect(accepted).toBe("queued");
    const live = await running(c);
    // B comes back on its own file (not re-elected: C holds the admission) with its stop still in its local stop file.
    const restarted = await restart(b, "boot-3");
    await new Promise((resolve) => setTimeout(resolve, 20 * SWEEP_MS + 1_000));
    expect(await control(c)).toMatchObject({ mode: "running" });
    expect({ queued: await status(c, queued), live: await status(c, live) }).toEqual({ queued: "queued", live: "running" });
    expect(await pending(c)).toBe(0);
    expect((await getStop(restarted)).stopped).toBeNull();
  }, CASE_MS);

  it("an emergency stop lifted while its server was down: re-elected on restart, that server cancels no work admitted after the lift", async () => {
    const { a, b, electB, restart, serve, enroll } = await deployment();
    await electB();
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    await b.close();
    expect(await post(a, "resume", { version: (await getStop(a)).version })).toMatchObject({ stopped: null });
    const three: RuntimeIdentity = { ...one, revision: 3, runtimeId: "three", incarnation: "boot-c" };
    const c = await serve("c", three, enroll(three, true));
    const { id: queued } = await c.client.run({ input: "later", afterSeconds: 3600 }, { background: true });
    const live = await running(c);
    // B comes back on its own file and is re-elected (C drains, its work stays its own), its stop still in its local file.
    const restarted = await restart(b, "boot-3", { elect: true });
    await new Promise((resolve) => setTimeout(resolve, 20 * SWEEP_MS + 1_000));
    expect(await control(c)).toMatchObject({ mode: "running" });
    expect({ queued: await status(c, queued), live: await status(c, live) }).toEqual({ queued: "queued", live: "running" });
    expect(await pending(c)).toBe(0);
    expect(await admission(restarted)).toBe("queued");
  }, CASE_MS);

  it("a later peer stop is honoured by a restarted server holding a stale local stop, and its lift admits again", async () => {
    const { a, b, electB, restart } = await deployment();
    await electB();
    await post(b, "stop", { reason: "first" });
    await b.close();
    await post(a, "resume", { version: (await getStop(a)).version });
    const restarted = await restart(b, "boot-3", { elect: true });
    await post(a, "stop", { reason: "second" });
    expect(await control(restarted)).toMatchObject({ mode: "stopped", reason: "second" });
    expect(await admission(restarted)).toBe("deployment_stopped");
    await post(a, "resume");
    expect(await control(restarted)).toMatchObject({ mode: "running" });
    expect(await admission(restarted)).toBe("queued");
  }, CASE_MS);

  it("both servers restarted while stopped refuse and report the stop, and a resume from a restarted server admits", async () => {
    const { a, b, electB, restart } = await deployment();
    await electB();
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const a2 = await restart(a, "boot-1b", { fresh: true });
    const b2 = await restart(b, "boot-3", { elect: true });
    for (const server of [a2, b2]) {
      expect(await admission(server)).toBe("deployment_stopped");
      expect((await getStop(server)).stopped).toMatchObject({ reason: "incident", cancelInFlight: true });
    }
    expect(await post(b2, "resume")).toMatchObject({ stopped: null });
    expect(await admission(b2)).toBe("queued");
    expect(await admission(a2)).not.toBe("deployment_stopped");
    expect((await getStop(a2)).stopped).toBeNull();
  }, CASE_MS);

  it("a restart during a stop that waits on an outstanding lease: an acknowledged stop holds on the restarted server", async () => {
    const { a, b, electB, restart } = await deployment();
    await electB();
    let release: (() => void) | undefined;
    const held = b.handle.deploymentStop.withAdmission(() => new Promise<void>((resolve) => { release = resolve; }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"), { timeout: 3_000, interval: 2 });
    const stopping = post(b, "stop", { reason: "maintenance" }).then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await admission(b)).toBe("deployment_stopped");
    const closing = b.close();
    release!();
    await held;
    await closing;
    const outcome = await stopping;
    const restarted = await restart(b, "boot-3", { elect: true, fresh: true });
    const row = await control(restarted);
    if (outcome.ok) {
      expect(row).toMatchObject({ mode: "stopped" });
      expect(await admission(restarted)).toBe("deployment_stopped");
      expect(await admission(a)).toBe("deployment_stopped");
    } else {
      expect(await admission(restarted)).toBe((row?.mode ?? "running") === "running" ? "queued" : "deployment_stopped");
    }
  }, CASE_MS);

  it("a restart during an emergency stop that waits on a peer's settlement: the stop holds and every run ends", async () => {
    const { a, b, electB, restart } = await deployment();
    const runA = await running(a);
    await electB();
    const runB = await running(b);
    const stopping = post(b, "stop", { reason: "incident", cancelInFlight: true }).catch((error: unknown) => error);
    await vi.waitFor(async () => expect(await control(b)).toMatchObject({ mode: "emergency" }), { timeout: 3_000, interval: 2 });
    const restarted = await restart(b, "boot-3", { elect: true });
    await stopping;
    await vi.waitFor(async () => {
      expect(await status(restarted, runA)).toBe("cancelled");
      expect(ended).toContain(await status(restarted, runB));
    }, { timeout: REACH_MS, interval: SWEEP_MS });
    expect(await admission(restarted)).toBe("deployment_stopped");
    expect(await admission(a)).toBe("deployment_stopped");
    await vi.waitFor(async () => expect(await pending(restarted)).toBe(0), { timeout: REACH_MS, interval: SWEEP_MS });
  }, CASE_MS);
});
