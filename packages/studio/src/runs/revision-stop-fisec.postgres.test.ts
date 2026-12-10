// fi-sec findings on the shared-row deployment stop, on Postgres: two Studio servers share one Postgres schema (runs and revision
// ledger), each with its own SQLite file, wired as the agent server wires them. Revision overlap is on; A holds generation 1 and
// drains, B is elected generation 2 before any stop, so B admits runs.
// 1. A read does not authorize a resume: B's emergency stop over A's plain stop holds when a reader GETs A and a resume on A,
//    which only saw its own plain stop, carries no version. The GET reports the row's stop and the version it reflects.
// 2. The deployment.stop receipt a stop still owes survives a peer's lift seen while the audit log is down, and is written
//    exactly once later (a stop controller bound to the Postgres ledger, with a stand-in audit log that can fail).
// 3. A re-stop asking cancelInFlight on a server that holds a plain stop escalates: an emergency at a new row version, the
//    in-flight run cancelled, a deployment.stop receipt that says cancelInFlight.
// The model is a function model only a cancel ends; no provider is called. Runs only when OMEGA_TEST_POSTGRES_URL names a
// database; the URL is not printed.
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioReceiptList } from "@omega/studio-protocol";
import { StudioDeploymentStop } from "../deployment-stop.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { DeploymentControlMode } from "../store/revision-control.js";
import { openPostgresRevisionLedger } from "../store/revision-ledger.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { closeRevisionStopPostgresServer, runRevisionStopPostgresCleanups } from "../../test/revision-stop-postgres.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const DEPLOYMENT = "stop-fisec-deployment";
const SWEEP_MS = 20;
/** One sweep interval, plus a generous margin for a database on a loaded host. */
const BOUND_MS = SWEEP_MS + 3_000;
const CASE_MS = 60_000;
const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };
const gated: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
function fixture() {
  const model = functionModel({ id: "stop-fisec-gated", respond: () => new Promise<string>(() => undefined) });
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
interface Server { readonly store: StudioDevStore; readonly ledger: Ledger; readonly handle: StudioServerHandle; readonly client: StudioClient }

let serial = 0;
/** A fresh schema (dropped after the case) and a scratch directory. */
async function schemaAndDir(): Promise<{ readonly schema: string; readonly dir: string }> {
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
  serial += 1;
  const schema = `omega_stop_fisec_${String(process.pid)}_${String(serial)}`;
  await dropPostgresStudioRunStoreSchema(url!, schema);
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-stop-fisec-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return { schema, dir };
}
/** One deployment: A elected at generation 1, then B elected at generation 2. */
async function deployment() {
  const { schema, dir } = await schemaAndDir();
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
    cleanups.push(() => closed ??= closeRevisionStopPostgresServer(store, external, ledger, handle));
    return { store, ledger, handle, client: new StudioClient({ baseUrl: handle.url, token: handle.token }) };
  };
  const a = await serve("a", one, async (ledger) => {
    await ledger.ownership.register(one, 300_000);
    expect(await ledger.ownership.activate(one, 0, 1)).toBe(1);
  });
  const b = await serve("b", two);
  await b.ledger.ownership.register(two, 300_000);
  expect(await b.ledger.ownership.activate(two, 1, 1)).toBe(2);
  return { a, b };
}

interface StopState { readonly stopped: { readonly at: string; readonly by: string; readonly reason?: string; readonly cancelInFlight: boolean } | null; readonly version?: number }
const post = (server: Server, route: string, body: Record<string, unknown> = {}) => server.client.send<StopState>("POST", `/studio/v1/deployment/${route}`, body);
const get = (server: Server) => server.client.send<StopState>("GET", "/studio/v1/deployment/stop");
const row = (server: Server) => server.ledger.readDeploymentControl(DEPLOYMENT);
const status = async (server: Server, runId: string) => (await server.store.runStore.index.get(runId))?.status;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const answerOf = (work: Promise<unknown>) => work.then(() => "ok", (error: unknown) => `${String((error as { status?: unknown }).status ?? "")} ${String((error as { code?: unknown }).code ?? error)}`);
/** A background start: its status, or the refusal's code and HTTP status. */
const start = (server: Server) => server.client.run({ input: "work" }, { background: true })
  .then((run) => String(run.status), (error: unknown) => `${String((error as { code?: unknown }).code ?? error)} ${String((error as { status?: unknown }).status ?? "")}`);
async function running(server: Server): Promise<string> {
  const { id: runId } = await server.client.run({ input: "work" }, { background: true });
  await vi.waitFor(async () => expect(await status(server, runId)).toBe("running"), { timeout: 5_000, interval: 10 });
  return runId;
}
/** The run's status once it is cancelled, or the status it holds when the bound runs out. */
async function settled(server: Server, runId: string): Promise<string | undefined> {
  const deadline = Date.now() + BOUND_MS;
  while (Date.now() < deadline && await status(server, runId) !== "cancelled") await sleep(SWEEP_MS);
  return status(server, runId);
}
/** The deployment.stop receipts a stop call wrote (not the per-run late-execution ones), oldest first. */
const stopReceipts = async (server: Server) => (await server.client.send<StudioReceiptList>("GET", "/studio/v1/receipts")).receipts
  .filter((item) => item.action === "deployment.stop" && item.runId === null).reverse();

describe.skipIf(url === undefined || url === "")("fi-sec 1: a read does not authorize a resume (Postgres, OMEGA_TEST_POSTGRES_URL)", () => {
  it("B's emergency stop over A's plain stop holds when a reader GETs A and A resumes with no version", async () => {
    const { a, b } = await deployment();
    await post(a, "stop", { reason: "maintenance" });
    const plain = (await row(b))!;
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const emergency = (await row(b))!;
    expect([plain.mode, emergency.mode, emergency.version > plain.version]).toEqual(["stopped", "emergency", true]);
    await get(a); // a deployment:read caller; the operator resuming on A only ever saw A's own plain stop
    const resumed = await answerOf(post(a, "resume"));
    await sleep(10 * SWEEP_MS); // B's sweep ticks observe whatever the resume wrote
    const after = await row(b);
    expect({
      resume: resumed,
      row: { mode: after?.mode, version: after?.version },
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
    const { a, b } = await deployment();
    await post(a, "stop", { reason: "maintenance" });
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const emergency = (await row(b))!;
    const seen = await get(a);
    expect({ cancelInFlight: seen.stopped?.cancelInFlight, reason: seen.stopped?.reason, version: seen.version })
      .toEqual({ cancelInFlight: true, reason: "incident", version: emergency.version });
  }, CASE_MS);

  it("a resume on A carrying the version its GET reported lifts the emergency stop on every server", async () => {
    const { a, b } = await deployment();
    await post(a, "stop", { reason: "maintenance" });
    await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const seen = await get(a);
    expect(await answerOf(post(a, "resume", { version: seen.version }))).toBe("ok");
    expect(await row(b)).toMatchObject({ mode: "running" });
    await vi.waitFor(async () => expect((await get(b)).stopped).toBeNull(), { timeout: BOUND_MS, interval: SWEEP_MS });
    expect(["queued", "starting", "running"]).toContain(await start(b));
  }, CASE_MS);
});

describe.skipIf(url === undefined || url === "")("fi-sec 3: a re-stop with cancelInFlight on a server holding a plain stop escalates (Postgres)", () => {
  it("B holds a plain stop with a run in flight: a re-stop on B with cancelInFlight cancels it at a new emergency version", async () => {
    const { b } = await deployment();
    const runId = await running(b);
    await post(b, "stop", { reason: "maintenance" });
    const plain = (await row(b))!;
    expect([plain.mode, await status(b, runId)]).toEqual(["stopped", "running"]);
    const answer = await post(b, "stop", { reason: "incident", cancelInFlight: true });
    const run = await settled(b, runId);
    const after = await row(b);
    const receipts = await stopReceipts(b);
    expect({
      answer: answer.stopped?.cancelInFlight,
      row: { mode: after?.mode, newVersion: (after?.version ?? 0) > plain.version },
      run,
      receipt: receipts.at(-1)?.detail
    }).toEqual({
      answer: true,
      row: { mode: "emergency", newVersion: true },
      run: "cancelled",
      receipt: expect.objectContaining({ cancelInFlight: true, reason: "incident" })
    });
  }, CASE_MS);

  it("A holds a plain stop while B runs: a re-stop on A with cancelInFlight cancels B's run at a new emergency version", async () => {
    const { a, b } = await deployment();
    const runId = await running(b);
    await post(a, "stop", { reason: "maintenance" });
    const plain = (await row(b))!;
    expect([plain.mode, await status(b, runId)]).toEqual(["stopped", "running"]);
    const answer = await post(a, "stop", { reason: "incident", cancelInFlight: true });
    const run = await settled(b, runId);
    const after = await row(b);
    const receipts = await stopReceipts(a);
    expect({
      answer: answer.stopped?.cancelInFlight,
      row: { mode: after?.mode, newVersion: (after?.version ?? 0) > plain.version },
      run,
      receipt: receipts.at(-1)?.detail
    }).toEqual({
      answer: true,
      row: { mode: "emergency", newVersion: true },
      run: "cancelled",
      receipt: expect.objectContaining({ cancelInFlight: true, reason: "incident" })
    });
  }, CASE_MS);

  it("a plain re-stop over a plain stop keeps the row version and the run in flight", async () => {
    const { b } = await deployment();
    const runId = await running(b);
    await post(b, "stop", { reason: "maintenance" });
    const plain = (await row(b))!;
    const answer = await post(b, "stop", { reason: "maintenance again" });
    await sleep(5 * SWEEP_MS);
    expect({ answer: answer.stopped?.cancelInFlight, row: (await row(b))?.version, run: await status(b, runId) })
      .toEqual({ answer: false, row: plain.version, run: "running" });
  }, CASE_MS);
});

interface Entry { readonly id?: string; readonly action: string }
/** A stop controller bound to the Postgres ledger, with an audit log that fails while `failing`. Runtime two is the peer. */
async function controller() {
  const { schema, dir } = await schemaAndDir();
  const ledger = await openPostgresRevisionLedger(url!, { schema });
  cleanups.push(() => ledger.close());
  await ledger.ownership.register(one, 300_000);
  expect(await ledger.ownership.activate(one, 0, 1)).toBe(1);
  await ledger.ownership.register(two, 300_000);
  expect(await ledger.ownership.activate(two, 1, 1)).toBe(2);
  const appended: Entry[] = [];
  const log = {
    failing: true,
    async get(id: string) { return appended.find((entry) => entry.id === id); },
    async append(entry: Entry) { if (log.failing) throw new Error("audit outage"); appended.push(entry); return entry; }
  };
  const location = path.join(dir, "server.sqlite");
  const stopFileText = () => {
    const runtimeFile = readdirSync(dir).find((file) => file.startsWith("server.sqlite.deployment-stop.runtime-") && file.endsWith(".json"));
    expect(runtimeFile).toBeDefined();
    return readFileSync(path.join(dir, runtimeFile!), "utf8");
  };
  const open = async () => {
    const stop = StudioDeploymentStop.open(location, log as never);
    cleanups.push(() => stop.close());
    await stop.bindShared(ledger, one);
    return stop;
  };
  const peer = async (mode: DeploymentControlMode) => {
    const expectedVersion = (await ledger.readDeploymentControl(DEPLOYMENT))?.version ?? 0;
    expect(await ledger.writeDeploymentControl({ deploymentId: DEPLOYMENT, runtime: two, expectedVersion, mode, actor: "peer", reason: "peer" })).toMatchObject({ written: true });
  };
  const written = (id: string) => appended.filter((entry) => entry.id === id && entry.action === "deployment.stop").length;
  return { log, open, peer, written, stopFileText };
}
async function readThrough(stop: StudioDeploymentStop): Promise<void> {
  await stop.readState().catch(() => undefined);
  await sleep(20);
}
async function stoppedOwing(c: Awaited<ReturnType<typeof controller>>): Promise<{ readonly stop: StudioDeploymentStop; readonly owed: string }> {
  const stop = await c.open();
  await expect(stop.stop({ by: "operator", reason: "maintenance" })).rejects.toThrow("audit outage");
  const saved = JSON.parse(c.stopFileText()) as { stopReceipt?: { id?: unknown } };
  expect(typeof saved.stopReceipt?.id).toBe("string");
  return { stop, owed: String(saved.stopReceipt!.id) };
}

describe.skipIf(url === undefined || url === "")("fi-sec 2: an owed deployment.stop receipt survives a peer's lift (Postgres revision ledger)", () => {
  it("a lift observed while the append fails leaves the receipt owed; a later append writes it exactly once", async () => {
    const c = await controller();
    const { stop, owed } = await stoppedOwing(c);
    await c.peer("running");
    await readThrough(stop);
    const lifted = stop.state().stopped === null;
    const owedOnDisk = c.stopFileText().includes(owed);
    c.log.failing = false;
    for (let attempt = 0; attempt < 4; attempt++) await readThrough(stop);
    expect({ lifted, owedOnDisk, written: c.written(owed) }).toEqual({ lifted: true, owedOnDisk: true, written: 1 });
  }, CASE_MS);

  it("a lift found at bind while the append fails leaves the receipt owed; a restart writes it exactly once", async () => {
    const c = await controller();
    const { stop, owed } = await stoppedOwing(c);
    await stop.close();
    await c.peer("running"); // the peer lifts the stop while this server is down
    const restarted = await c.open();
    await sleep(20);
    const lifted = restarted.state().stopped === null;
    const owedOnDisk = c.stopFileText().includes(owed);
    await restarted.close();
    c.log.failing = false;
    const again = await c.open();
    for (let attempt = 0; attempt < 4; attempt++) await readThrough(again);
    expect({ lifted, owedOnDisk, written: c.written(owed) }).toEqual({ lifted: true, owedOnDisk: true, written: 1 });
  }, CASE_MS);
});
