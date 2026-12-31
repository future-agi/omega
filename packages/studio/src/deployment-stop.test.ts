// Deterministic fixtures and real HTTP/SQLite. No provider or external network is used.
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioReceiptList } from "@omega/studio-protocol";
import { StudioDeploymentStop } from "./deployment-stop.js";
import { StudioRunRegistry } from "./active-runs.js";
import { startStudioServer, type StudioServerHandle, type StudioServerOptions } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { openStudioControls } from "./interrupts/controls.js";
import { studioAuditLocation } from "./interrupts/controls.js";
import { StudioReceiptLog } from "./receipts/receipt-log.js";
import { startStudioExecution, type StudioExecutionContext } from "./run-execution.js";
import { startStudioV1Run } from "./threads/run-start.js";
import { admitOnThread } from "./threads/thread-admission.js";
import { startStudioExperiment } from "./experiments/runner.js";
import { runExperimentRow } from "./experiments/row-run.js";
import { STUDIO_ROUTES } from "./routes/index.js";
import type { StudioRouteContext, StudioServerState } from "./routes/route.js";
import type { StudioProject } from "./project/types.js";

const MESSAGE = "This deployment is stopped; new work is refused until it is resumed";
const refusal = { code: "deployment_stopped", status: 503, message: MESSAGE };
/** The 503 body: the code and message as before, and the run-control refusal naming who stopped the deployment. */
const STOPPED_BODY = { error: { code: "deployment_stopped", message: MESSAGE, details: { refusal: { kind: "state", code: "DEPLOY_STOPPED",
  message: "This deployment is stopped by operator; it answers again after a resume (omega deploy start, or POST /studio/v1/deployment/resume)." } } } };
const operations = ["createRun", "createThreadRun", "sendChatMessage", "editChatMessage", "retryChatReply",
  "rerunRun", "continueRun", "resumeRun", "forkRun", "resolveInterrupt", "startExperiment"];
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const gatedFlow: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
const twoSteps: AgentWorkflow = {
  id: "two-steps", name: "Two steps", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "first", kind: "agent", config: { agentId: "agent" } }, { id: "second", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "first" }, { id: "b", source: "first", target: "second" }, { id: "c", source: "second", target: "final" }]
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function directory() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-deployment-stop-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function start(givenDir?: string, options: Partial<StudioServerOptions> = {}) {
  const dir = givenDir ?? await directory();
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  let release!: () => void;
  let entered!: () => void;
  const opened = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let steps = 0;
  const model = functionModel({ id: "stop-gated-deterministic", respond: async () => { steps += 1; entered(); await opened; return "answered"; } });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const agents = [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }];
  const project: StudioProject = {
    name: "stop-fixture", root: dir, source: "manifest", secretValues: [],
    entries: [echo, gatedFlow, twoSteps].map((workflow) => ({
      id: workflow.id, kind: "workflow", label: workflow.name, source: { module: "./fixture.ts", export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow, runnerOptions: workflow === echo ? {} : { runtime, agents } } }
    }))
  };
  let server: StudioServerHandle;
  try { server = await startStudioServer({ project, devStore, ...options }); } catch (error) { devStore.close(); throw error; }
  let closed = false;
  const close = async () => { if (closed) return; closed = true; release(); await server.close(); devStore.close(); };
  cleanups.push(close);
  return { dir, devStore, server, close, release, started, steps: () => steps, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}
function snapshot(store: StudioDevStore) {
  const tables = store.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
  return tables.map((table) => {
    const name = String(table.name);
    return [name, store.sqlite.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()];
  });
}
async function request(server: StudioServerHandle, method: string, route: string, body?: unknown, key?: string) {
  return fetch(`${server.url}${route}`, {
    method, headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...(key === undefined ? {} : { "idempotency-key": key }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}
const receipts = (client: StudioClient) => client.send<StudioReceiptList>("GET", "/studio/v1/receipts");

describe("deployment stop admission over real Studio HTTP", () => {
  it("refuses every BASE work operation before keys, records, links, policies, interrupts or receipts", async () => {
    const { client, server, devStore, dir } = await start();
    const thread = await client.createThread({ entryId: "echo" });
    const first = await client.runOnThread(thread.id, { input: "before" }, { idempotencyKey: "prior-run" });
    const continued = await request(server, "POST", `/studio/v1/runs/${first.id}/rerun`, {}, "prior-write");
    expect(continued.ok).toBe(true);
    await continued.json();
    const beforeStop = await receipts(client);
    const stopped = await server.deploymentStop.stop({ by: "operator", reason: "maintenance", cancelInFlight: true });
    expect(stopped.stopped).toMatchObject({ by: "operator", reason: "maintenance", cancelInFlight: true });
    const afterStop = await receipts(client);
    expect(afterStop.total).toBe(beforeStop.total + 1);
    expect(afterStop.receipts[0]).toMatchObject({ action: "deployment.stop", actor: "operator", detail: { reason: "maintenance", cancelInFlight: true } });
    const before = snapshot(devStore);
    const files = await readdir(dir);
    const routes = STUDIO_ROUTES.filter((route) => operations.includes(route.operationId ?? ""));
    expect(routes.map((route) => route.operationId).sort()).toEqual([...operations].sort());
    for (const route of routes) {
      const url = route.path.replace(/\{threadId\}/g, thread.id).replace(/\{runId\}/g, first.id).replace(/\{[^}]+\}/g, "missing");
      for (const key of [undefined, `fresh-${route.operationId}`, "prior-run", "prior-write"]) {
        const response = await request(server, route.method, url, {}, key);
        expect(response.status, `${route.operationId} ${key}`).toBe(503);
        expect(await response.json()).toEqual(STOPPED_BODY);
        expect(response.headers.get("studio-receipt-id")).toBeNull();
        expect(response.headers.get("idempotent-replayed")).toBeNull();
      }
    }
    expect(snapshot(devStore)).toEqual(before);
    expect(await readdir(dir)).toEqual(files);
    expect(await receipts(client)).toEqual(afterStop);
    expect((await client.getRun(first.id)).status).toBe("succeeded");
    expect((await client.getThread(thread.id)).id).toBe(thread.id);
    expect((await request(server, "GET", "/docs")).status).toBe(200);
    expect(await server.deploymentStop.stop({ by: "other", reason: "ignored" })).toEqual(stopped);
    expect(await receipts(client)).toEqual(afterStop);
    expect(await server.deploymentStop.resume({ by: "operator-two" })).toEqual({ stopped: null });
    expect(await server.deploymentStop.resume({ by: "operator-three" })).toEqual({ stopped: null });
    const resumed = await receipts(client);
    expect(resumed.total).toBe(afterStop.total + 1);
    expect(resumed.receipts[0]).toMatchObject({ action: "deployment.resume", actor: "operator-two", detail: { reason: "maintenance", cancelInFlight: true } });
    expect((await client.runOnThread(thread.id, { input: "after" })).status).toBe("succeeded");
  });

  it("does not interrupt the running tail; explicit reads, cancels and deletes still work", async () => {
    const { client, server, devStore, started } = await start();
    const thread = await client.createThread({ entryId: "gated" });
    const tail = await client.runOnThread(thread.id, { input: "hold" }, { background: true });
    await started;
    await server.deploymentStop.stop({ by: "operator", cancelInFlight: false });
    const before = snapshot(devStore);
    const receiptBefore = await receipts(client);
    const response = await request(server, "POST", `/studio/v1/threads/${thread.id}/runs`, { input: "replace", multitaskStrategy: "interrupt" }, "interrupt-tail");
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(STOPPED_BODY);
    expect(snapshot(devStore)).toEqual(before);
    expect(await receipts(client)).toEqual(receiptBefore);
    expect((await client.getRun(tail.id)).status).toBe("running");
    expect((await client.cancel(tail.id)).status).toBe("cancelled");
    expect((await client.deleteThread(thread.id)).threadId).toBe(thread.id);
  });

  it("keeps admission across a thread wait and completes multitask interruption before stop", async () => {
    const { client, server, devStore, started } = await start();
    const thread = await client.createThread({ entryId: "gated" });
    const tail = await client.runOnThread(thread.id, { input: "hold" }, { background: true });
    await started;
    const release = await admitOnThread(devStore, thread.id);
    const pending = stopRepairBackgroundRequest(server, `/studio/v1/threads/${thread.id}/runs`,
      { input: "replace", multitaskStrategy: "interrupt" }, "waiting-admission");
    let stopping: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(devStore.sqlite.prepare("SELECT key FROM studio_idempotency WHERE key = ?").get("waiting-admission")).toBeDefined());
      let stopped = false;
      stopping = server.deploymentStop.stop({ by: "operator" }).then(() => { stopped = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      release();
      const response = await pending;
      expect(response.status).toBe(202);
      expect(response.headers.get("studio-receipt-id")).not.toBeNull();
      await response.json();
      await stopping;
      expect((await client.getRun(tail.id)).status).toBe("cancelled");
      expect(devStore.sqlite.prepare("SELECT key FROM studio_idempotency WHERE key = ?").get("waiting-admission")).toBeDefined();
      expect((await client.threadRuns(thread.id)).runs).toHaveLength(2);
    } finally { release(); await pending; await stopping; }
  });

  it("loads persisted state on reopening, persists resume, and starts stopped before listening", async () => {
    const dir = await directory();
    const first = await start(dir, { startStopped: true });
    const expected = first.server.deploymentStop.state();
    expect(expected.stopped).toMatchObject({ by: "deployment", reason: "started stopped", cancelInFlight: false });
    await expect(first.client.run({ entry: "echo", input: 1 })).rejects.toMatchObject({ code: "deployment_stopped", status: 503 });
    await first.close();
    const second = await start(dir, { startStopped: true });
    expect(second.server.deploymentStop.state()).toEqual(expected);
    expect((await receipts(second.client)).receipts.filter((item) => item.action === "deployment.stop")).toHaveLength(1);
    await second.server.deploymentStop.resume({ by: "operator" });
    await second.close();
    const third = await start(dir);
    expect(third.server.deploymentStop.state()).toEqual({ stopped: null });
    expect((await third.client.run({ entry: "echo", input: 2 })).status).toBe("succeeded");
  });

  it.each(["{", "null", "{}", '{"stopped":false}', '{"stopped":{"at":"bad","by":"x","cancelInFlight":false}}',
    '{"stopped":null,"stopIdentity":{"instance":"4b0f927f-a4a5-4b5b-8c5a-f8e59d50c4db","writeId":"b41fd0a9-60cf-44f4-b9ba-27d844fca04b"}}',
    '{"stopped":{"at":"2026-11-27T00:00:00.000Z","by":"x","cancelInFlight":false},"stopIdentity":{"instance":"bad","writeId":"bad"}}'])
    ("fails startup closed for invalid persisted bytes %s", async (bytes) => {
      const dir = await directory();
      await writeFile(path.join(dir, "studio.sqlite.deployment-stop.json"), bytes);
      const beforeListen = vi.fn();
      await expect(start(dir, { beforeListen })).rejects.toThrow();
      expect(beforeListen).not.toHaveBeenCalled();
    });
});

describe("shared deployment stop controller and internal entry points", () => {
  async function controls() {
    const dir = await directory();
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    const controls = await openStudioControls(store);
    cleanups.push(() => { controls.close(); store.close(); });
    return { dir, store, controls, stop: controls.deploymentStop };
  }

  it("serializes competing transitions, snapshots inputs and returns detached state", async () => {
    const { controls: c, stop } = await controls();
    const input = { by: "one", reason: "first", cancelInFlight: true };
    const first = stop.stop(input);
    input.reason = "changed";
    const duplicate = stop.stop({ by: "two" });
    const resume = stop.resume({ by: "three" });
    const last = stop.stop({ by: "four" });
    expect(await duplicate).toEqual(await first);
    expect((await first).stopped?.reason).toBe("first");
    expect(await resume).toEqual({ stopped: null });
    expect((await last).stopped?.by).toBe("four");
    const state = stop.state();
    if (state.stopped !== null) Object.assign(state.stopped, { by: "mutated" });
    expect(stop.state().stopped?.by).toBe("four");
    expect((await c.receipts.list()).receipts.map((item) => [item.action, item.actor])).toEqual([
      ["deployment.stop", "four"], ["deployment.resume", "three"], ["deployment.stop", "one"]
    ]);
  });

  it("ignores inherited optional fields and rejects invalid own input without writes", async () => {
    const { stop, controls: c } = await controls();
    const inherited = Object.assign(Object.create({ reason: "inherited", cancelInFlight: true }), { by: "operator" });
    expect((await stop.stop(inherited)).stopped).toMatchObject({ by: "operator", cancelInFlight: false });
    expect(stop.state().stopped).not.toHaveProperty("reason");
    await stop.resume({ by: "operator" });
    const before = await c.receipts.list();
    for (const input of [{ by: "" }, { by: "operator", reason: "x".repeat(281) }, { by: "operator", reason: "a\nb" },
      { by: "operator", cancelInFlight: "yes" }, Object.create({ by: "inherited" })]) {
      await expect(stop.stop(input as never)).rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(stop.state()).toEqual({ stopped: null });
    expect(await c.receipts.list()).toEqual(before);
  });

  it("refuses a resume version that is not a non-negative integer without writes; unbound, a valid one lifts the stop", async () => {
    const { stop, controls: c } = await controls();
    await stop.stop({ by: "operator" });
    const before = await c.receipts.list();
    for (const version of [-1, 1.5, "2", null, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(stop.resume({ by: "operator", version } as never)).rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(stop.state().stopped).not.toBeNull();
    expect(await c.receipts.list()).toEqual(before);
    // Unbound, a mismatched version is refused as stale, and the current control version lifts the stop.
    await expect(stop.resume({ by: "operator", version: 7 })).rejects.toMatchObject({ status: 409, details: { refusal: { code: "RUNCTL_VERSION_STALE" }, version: 1 } });
    expect(await stop.resume({ by: "operator", version: 1 })).toEqual({ stopped: null });
  });

  it("answers 400 invalid_request to a resume body that is not an object or carries a bad version, and holds the stop", async () => {
    const { server } = await start();
    expect((await request(server, "POST", "/studio/v1/deployment/stop", {})).status).toBe(200);
    for (const body of [[1], "x", { version: "2" }, { version: -1 }]) {
      const response = await request(server, "POST", "/studio/v1/deployment/resume", body);
      expect([response.status, ((await response.json()) as { error?: { code?: string } }).error?.code]).toEqual([400, "invalid_request"]);
    }
    expect(await (await request(server, "GET", "/studio/v1/deployment/stop")).json()).toMatchObject({ stopped: { cancelInFlight: false } });
    const resumed = await request(server, "POST", "/studio/v1/deployment/resume", { by: "ignored", other: true });
    expect(resumed.status).toBe(200);
    expect(await resumed.json()).toMatchObject({ stopped: null, control: { scope: "deployment", action: "resume", result: { status: "applied" } } });
  });

  it("keeps state and receipts unchanged when the atomic destination cannot be replaced", async () => {
    const { store, stop, controls: c } = await controls();
    const file = `${store.location}.deployment-stop.json`;
    await mkdir(file);
    await expect(stop.stop({ by: "operator" })).rejects.toThrow();
    expect(stop.state()).toEqual({ stopped: null });
    expect((await c.receipts.list()).total).toBe(0);
    await rm(file, { recursive: true });
    const stopped = await stop.stop({ by: "operator" });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ ...stopped, stopIdentity: { instance: expect.any(String), writeId: expect.any(String) } });
    await rename(file, `${file}.saved`);
    await mkdir(file);
    await expect(stop.resume({ by: "operator" })).rejects.toThrow();
    expect(stop.state()).toEqual(stopped);
  });

  it("publishes only after rename and refuses admission if the audit append fails", async () => {
    const { store, stop, controls: c } = await controls();
    vi.spyOn(c.receipts, "append").mockImplementationOnce(async () => {
      expect(JSON.parse(await readFile(`${store.location}.deployment-stop.json`, "utf8")))
        .toEqual({ ...stop.state(), stopIdentity: { instance: expect.any(String), writeId: expect.any(String) },
          stopReceipt: { id: expect.any(String), by: "operator", detail: expect.objectContaining({ cancelInFlight: false }) } });
      throw new Error("audit unavailable");
    });
    await expect(stop.stop({ by: "operator" })).rejects.toThrow("audit unavailable");
    expect(() => stop.assertRunning()).toThrowError(expect.objectContaining(refusal));
    // N3: a later stop writes the owed receipt exactly once, under the id reserved for this stop; a reopen keeps owing nothing.
    const owed = JSON.parse(await readFile(`${store.location}.deployment-stop.json`, "utf8")).stopReceipt.id as string;
    const stops = async () => (await c.receipts.list()).receipts.filter((receipt) => receipt.action === "deployment.stop");
    expect(await stops()).toEqual([]);
    await stop.stop({ by: "someone else" });
    await stop.stop({ by: "someone else" });
    expect(await stops()).toEqual([expect.objectContaining({ id: owed, actor: "operator", operationId: "stopDeployment" })]);
    expect(JSON.parse(await readFile(`${store.location}.deployment-stop.json`, "utf8")))
      .toEqual({ ...stop.state(), stopIdentity: { instance: expect.any(String), writeId: owed } });
  });

  it("refuses internal run, row, experiment, decision and execution calls before dependencies are used", async () => {
    const { controls: c, stop, store } = await controls();
    await stop.stop({ by: "internal" });
    const state = { controls: c } as StudioServerState;
    const context = { state } as StudioRouteContext;
    const registry = new StudioRunRegistry();
    const execution = { deploymentStop: stop, registry } as StudioExecutionContext;
    const before = snapshot(store);
    await expect(startStudioV1Run(context, null, { input: 1 }, {})).rejects.toMatchObject(refusal);
    expect(() => startStudioExperiment(state, { entry: "echo", dataset: "missing" })).toThrowError(expect.objectContaining(refusal));
    await expect(runExperimentRow(state, execution, "echo", { input: 1 }, vi.fn())).rejects.toMatchObject(refusal);
    await expect(c.decisions.resolve(state, "missing", { decision: "approve" })).rejects.toMatchObject(refusal);
    expect(() => startStudioExecution(execution, { kind: "run", request: { input: 1 } })).toThrowError(expect.objectContaining(refusal));
    expect(registry.controllers.size).toBe(0);
    expect(snapshot(store)).toEqual(before);
    expect((await c.receipts.list()).total).toBe(1);
  });

  it("opens the same durable controller through the exported API", async () => {
    const dir = await directory();
    const location = path.join(dir, "studio.sqlite");
    const log = await StudioReceiptLog.open(studioAuditLocation(location), () => new Date());
    cleanups.push(() => log.close());
    const controller = StudioDeploymentStop.open(location, log);
    const stopped = await controller.stop({ by: "operator", reason: "reload" });
    expect(StudioDeploymentStop.open(location, log).state()).toEqual(stopped);
  });
});

// Lease repair updates only cases that previously required post-await refusal.
import * as stopRepairViews from "./threads/run-views.js";
import * as stopRepairModels from "./call-try/try-model.js";
import { StudioRunScheduler } from "./runs/schedule.js";
import { loadChatAgentEntry } from "./chat/agent-kind.js";
import { app as stopRepairApp, support as stopRepairAgent } from "../fixtures/studio-fixture/entries/support.ts";
import type { StudioTraceModelCall, StudioTraceTree } from "@omega/studio-protocol";

function stopRepairGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function recordedStopRepairCall() {
  const dir = await directory();
  const body = loadChatAgentEntry(stopRepairAgent, {
    module: { app: stopRepairApp, support: stopRepairAgent }, where: "./entries/support.ts#support"
  });
  const project: StudioProject = {
    name: "stop-recorded-call", root: dir, source: "manifest", secretValues: [],
    entries: [{ id: "support", kind: "agent", label: "Support", source: { module: "./entries/support.ts", export: "support" }, body }]
  };
  const fixture = await start(dir, { project });
  const run = await fixture.client.run({ entry: "support", input: { message: "Hello" } });
  expect(run.status).toBe("succeeded");
  const tree = await fixture.client.send<StudioTraceTree>("GET", `/studio/v1/runs/${run.id}/trace-tree`);
  const recorded = tree.nodes.find((node): node is StudioTraceModelCall => node.kind === "model" && node.nodeId === "support");
  expect(recorded).toBeDefined();
  const route = `/studio/v1/runs/${run.id}/calls/${encodeURIComponent(recorded!.call.callId)}/try`;
  // Call through, not a canned reply: prove the recorded fixture can dispatch before stopping it.
  const dispatch = vi.spyOn(stopRepairModels, "studioTryModel");
  const tried = await request(fixture.server, "POST", route, {});
  expect(tried.status).toBe(200);
  await tried.json();
  expect(dispatch).toHaveBeenCalledTimes(1);
  dispatch.mockClear();
  return { ...fixture, route, dispatch };
}

describe("deployment stop repair at asynchronous side-effect boundaries", () => {
  it.each([
    { strategy: "interrupt", boundary: "read" }, { strategy: "rollback", boundary: "read" },
    { strategy: "interrupt", boundary: "queue" }, { strategy: "rollback", boundary: "queue" }
  ] as const)("completes admitted $strategy across the cancellation $boundary await before stop", async ({ strategy, boundary }) => {
    const { client, server, devStore, started } = await start();
    const thread = await client.createThread({ entryId: "gated" });
    const tail = await client.runOnThread(thread.id, { input: "hold" }, { background: true });
    await started;
    expect((await client.getRun(tail.id)).status).toBe("running");
    const entered = stopRepairGate(), held = stopRepairGate();
    if (boundary === "read") {
      const read = stopRepairViews.readRunView;
      vi.spyOn(stopRepairViews, "readRunView").mockImplementationOnce(async (...args) => {
        entered.release();
        await held.promise;
        return read(...args);
      });
    } else {
      const cancel = StudioRunScheduler.prototype.cancel;
      vi.spyOn(StudioRunScheduler.prototype, "cancel").mockImplementationOnce(async function (this: StudioRunScheduler, runId, at) {
        const result = await cancel.call(this, runId, at);
        entered.release();
        await held.promise;
        return result;
      });
    }
    const key = `stop-${strategy}-${boundary}`;
    const pending = stopRepairBackgroundRequest(server, `/studio/v1/threads/${thread.id}/runs`, { input: "replace", multitaskStrategy: strategy }, key);
    let stopping: Promise<unknown> | undefined;
    try {
      await entered.promise;
      let stopped = false;
      stopping = server.deploymentStop.stop({ by: "operator" }).then(() => { stopped = true; });
      const before = snapshot(devStore), receiptBefore = await receipts(client);
      const refused = await request(server, "POST", `/studio/v1/threads/${thread.id}/runs`, { input: "late", multitaskStrategy: strategy }, `${key}-late`);
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual(STOPPED_BODY);
      expect(refused.headers.get("studio-receipt-id")).toBeNull();
      expect(snapshot(devStore)).toEqual(before);
      expect(await receipts(client)).toEqual(receiptBefore);
      expect(stopped).toBe(false);
      held.release();
      const response = await pending;
      expect(response.status).toBe(202);
      const replacement = await response.json() as { id: string; status: string };
      expect(replacement.status).toBe("running");
      expect(response.headers.get("studio-receipt-id")).not.toBeNull();
      await stopping;
      if (strategy === "interrupt") expect((await client.getRun(tail.id)).status).toBe("cancelled");
      else expect(devStore.index.get(tail.id)).toBeUndefined();
      expect((await client.threadRuns(thread.id)).runs.map((run) => run.id).sort())
        .toEqual((strategy === "interrupt" ? [tail.id, replacement.id] : [replacement.id]).sort());
      expect(devStore.sqlite.prepare("SELECT key FROM studio_idempotency WHERE key = ?").get(key)).toBeDefined();
      expect((await receipts(client)).receipts[0]).toMatchObject({ action: "deployment.stop" });
      expect((await client.cancel(replacement.id)).status).toBe("cancelled");
    } finally { held.release(); await pending; await stopping; }
  });

  it("refuses tryRunCall while stopped before model dispatch, idempotency or a write receipt", async () => {
    const { client, server, devStore, route, dispatch } = await recordedStopRepairCall();
    await server.deploymentStop.stop({ by: "operator" });
    const before = snapshot(devStore), receiptBefore = await receipts(client);
    for (const key of [undefined, "stop-try-call"]) {
      const response = await request(server, "POST", route, {}, key);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual(STOPPED_BODY);
      expect(response.headers.get("studio-receipt-id")).toBeNull();
      expect(response.headers.get("idempotent-replayed")).toBeNull();
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(snapshot(devStore)).toEqual(before);
    expect(await receipts(client)).toEqual(receiptBefore);
    expect((await request(server, "GET", route)).status).toBe(200);
  });

  it("keeps tryRunCall admission across asynchronous preparation and waits for its receipt", async () => {
    const { client, server, route, dispatch } = await recordedStopRepairCall();
    const entered = stopRepairGate(), held = stopRepairGate();
    const read = stopRepairViews.readRunView;
    vi.spyOn(stopRepairViews, "readRunView").mockImplementationOnce(async (...args) => {
      entered.release();
      await held.promise;
      return read(...args);
    });
    const pending = request(server, "POST", route, {}, "stop-try-preparing");
    let stopping: Promise<unknown> | undefined;
    try {
      await entered.promise;
      let stopped = false;
      stopping = server.deploymentStop.stop({ by: "operator" }).then(() => { stopped = true; });
      await receipts(client);
      expect(stopped).toBe(false);
      held.release();
      const response = await pending;
      expect(response.status).toBe(200);
      await response.json();
      expect(response.headers.get("studio-receipt-id")).not.toBeNull();
      expect(dispatch).toHaveBeenCalledTimes(1);
      await stopping;
      expect((await receipts(client)).receipts[0]).toMatchObject({ action: "deployment.stop" });
    } finally { held.release(); await pending; await stopping; }
  });
});

import { ActiveStudioRun } from "./active-runs.js";

function stopRepairBackgroundRequest(server: StudioServerHandle, route: string, body: unknown, key: string) {
  return fetch(`${server.url}${route}`, {
    method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json",
      prefer: "respond-async", "idempotency-key": key }, body: JSON.stringify(body)
  });
}

describe("deployment admission leases", () => {
  it("finishes an irreversible active-run cancel and its replacement before publishing stop", async () => {
    const { client, server, devStore, started } = await start();
    const thread = await client.createThread({ entryId: "gated" });
    const tail = await client.runOnThread(thread.id, { input: "hold" }, { background: true });
    await started;
    const entered = stopRepairGate(), held = stopRepairGate();
    const listen = ActiveStudioRun.prototype.listen;
    vi.spyOn(ActiveStudioRun.prototype, "listen").mockImplementationOnce(function (this: ActiveStudioRun, listener) {
      return listen.call(this, { event: listener.event, finish: (error) => {
        entered.release();
        void held.promise.then(() => listener.finish(error));
      } });
    });
    const pending = stopRepairBackgroundRequest(server, `/studio/v1/threads/${thread.id}/runs`,
      { input: "replacement", multitaskStrategy: "interrupt" }, "lease-active-cancel");
    let stopping: Promise<unknown> | undefined;
    try {
      await entered.promise;
      expect((await client.getRun(tail.id)).status).toBe("cancelled");
      let stopped = false;
      stopping = server.deploymentStop.stop({ by: "operator" }).then(() => { stopped = true; });
      const before = snapshot(devStore), receiptBefore = await receipts(client);
      const refused = await request(server, "POST", `/studio/v1/threads/${thread.id}/runs`,
        { input: "late", multitaskStrategy: "rollback" }, "lease-active-late");
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual(STOPPED_BODY);
      expect(refused.headers.get("studio-receipt-id")).toBeNull();
      expect(snapshot(devStore)).toEqual(before);
      expect(await receipts(client)).toEqual(receiptBefore);
      expect(stopped).toBe(false);
      expect(server.deploymentStop.state()).toEqual({ stopped: null });
      held.release();
      const response = await pending;
      expect(response.status).toBe(202);
      const replacement = await response.json() as { id: string; status: string };
      expect(replacement.status).toBe("running");
      expect(response.headers.get("studio-receipt-id")).not.toBeNull();
      await stopping;
      expect((await client.getRun(tail.id)).status).toBe("cancelled");
      expect((await client.threadRuns(thread.id)).runs.map((run) => run.id).sort()).toEqual([tail.id, replacement.id].sort());
      const audit = await receipts(client);
      expect(audit.receipts[0]).toMatchObject({ action: "deployment.stop" });
      expect(audit.receipts.some((receipt) => receipt.id === response.headers.get("studio-receipt-id"))).toBe(true);
    } finally { held.release(); await pending; await stopping; }
  });

  it("admits tryRunCall through stop inside provider lookup, then waits for generation and receipt", async () => {
    const { client, server, devStore, route, dispatch } = await recordedStopRepairCall();
    const entered = stopRepairGate(), generated = stopRepairGate(), held = stopRepairGate();
    const registry = stopRepairApp.runtime.providers;
    const get = registry.get.bind(registry);
    let stopping: Promise<unknown> | undefined;
    let stopped = false;
    const generate = vi.fn(async () => { generated.release(); await held.promise; return { content: "leased answer" }; });
    const lookup = vi.spyOn(registry, "get").mockImplementationOnce((id) => {
      const provider = get(id);
      // providerOf is still on the stack: its await continuation has not dispatched generation.
      expect(generate).not.toHaveBeenCalled();
      stopping = server.deploymentStop.stop({ by: "operator" }).then(() => { stopped = true; });
      entered.release();
      return { ...provider, generate };
    });
    const pending = request(server, "POST", route, {}, "lease-provider");
    try {
      await entered.promise;
      await generated.promise;
      const before = snapshot(devStore), receiptBefore = await receipts(client);
      expect(stopped).toBe(false);
      expect(server.deploymentStop.state()).toEqual({ stopped: null });
      const refused = await request(server, "POST", route, {}, "lease-provider-late");
      expect(refused.status).toBe(503);
      expect(await refused.json()).toEqual(STOPPED_BODY);
      expect(refused.headers.get("studio-receipt-id")).toBeNull();
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(generate).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(snapshot(devStore)).toEqual(before);
      expect(await receipts(client)).toEqual(receiptBefore);
      held.release();
      const response = await pending;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ reply: "leased answer" });
      expect(response.headers.get("studio-receipt-id")).not.toBeNull();
      await stopping;
      expect((await receipts(client)).receipts[0]).toMatchObject({ action: "deployment.stop" });
    } finally { held.release(); await pending; await stopping; }
  });

  it("bounds a leaked lease at ten seconds and records the outstanding count", async () => {
    const log = await StudioReceiptLog.open(":memory:", () => new Date());
    cleanups.push(() => log.close());
    const stop = StudioDeploymentStop.open(":memory:", log);
    const release = stop.admit();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let stopped = false;
      const pending = stop.stop({ by: "operator" }).then((state) => { stopped = true; return state; });
      expect(() => stop.admit()).toThrowError(expect.objectContaining(refusal));
      await vi.advanceTimersByTimeAsync(9_999);
      expect(stopped).toBe(false);
      expect(stop.state()).toEqual({ stopped: null });
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).stopped).toMatchObject({ by: "operator" });
      expect((await log.list()).receipts[0]).toMatchObject({ action: "deployment.stop", detail: { leasesOutstanding: 1 } });
      expect(vi.getTimerCount()).toBe(0);
      release(); release();
      await stop.resume({ by: "operator" });
      stop.admit()();
      await stop.stop({ by: "operator" });
      expect((await log.list()).receipts[0]?.detail).not.toHaveProperty("leasesOutstanding");
    } finally { release(); vi.useRealTimers(); }
  });

  it.each(["at once", "while an ordinary stop waits for it"] as const)("cancels a run whose caller waits before anything else, so that no next step begins: %s", async (when) => {
    const { client, server, started, release, steps } = await start();
    const answered = request(server, "POST", "/studio/v1/runs", { entry: "two-steps", input: "pay" }).then(async (response) => ({ status: response.status, body: await response.json() as { id?: string; status?: string } }));
    await started;
    const began = Date.now();
    const ordinary = when === "at once" ? undefined : request(server, "POST", "/studio/v1/deployment/stop", { reason: "maintenance" });
    if (ordinary !== undefined) await vi.waitFor(async () => expect((await request(server, "POST", "/studio/v1/runs", { entry: "echo", input: "new" })).status).toBe(503));
    const stop = await request(server, "POST", "/studio/v1/deployment/stop", { cancelInFlight: true, reason: "it does harm" });
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(await stop.json()).toMatchObject({ stopped: { cancelInFlight: true, reason: "it does harm" } });
    await ordinary;
    // The step that was under way ends now. The run is over, and its next step does not begin.
    release();
    const { status, body } = await answered;
    expect(status).toBeLessThan(500);
    expect((await client.getRun((await client.listRuns()).runs[0]!.id)).status).toBe("cancelled");
    expect(body.status ?? "cancelled").toBe("cancelled");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(steps()).toBe(1);
    expect((await receipts(client)).receipts.find((item) => item.action === "deployment.stop")).toMatchObject({ detail: { cancelInFlight: true, cancelled: 1, incomplete: 0 } });
  });

  it("keeps explicit cancel available while stopping and stopped", async () => {
    const { client, server, started } = await start();
    const first = await client.run({ entry: "gated", input: "first" }, { background: true });
    const second = await client.run({ entry: "gated", input: "second" }, { background: true });
    await started;
    const release = server.deploymentStop.admit();
    let stopped = false;
    const pending = server.deploymentStop.stop({ by: "operator" }).then(() => { stopped = true; });
    try {
      expect((await client.cancel(first.id)).status).toBe("cancelled");
      expect(stopped).toBe(false);
      release();
      await pending;
      expect((await client.cancel(second.id)).status).toBe("cancelled");
    } finally { release(); await pending; }
  });

  it("keeps the admission of one deployment apart from another deployment that is admitted inside it", async () => {
    const log = await StudioReceiptLog.open(":memory:", () => new Date());
    cleanups.push(() => log.close());
    const outer = StudioDeploymentStop.open(":memory:", log), inner = StudioDeploymentStop.open(":memory:", log);
    await outer.withAdmission(async () => {
      expect(inner.captureAdmission()).toBeUndefined();
      await inner.withAdmission(async () => {
        inner.releaseAdmission();
        expect(inner.captureAdmission()).toBeUndefined();
        expect(outer.captureAdmission()).toBeDefined();
        inner.outsideAdmission(() => expect(outer.captureAdmission()).toBeDefined());
        outer.outsideAdmission(() => expect(outer.captureAdmission()).toBeUndefined());
      });
      expect(outer.captureAdmission()).toBeDefined();
    });
  });

  it("releases on handler failure without leaking admission to detached continuations", async () => {
    const log = await StudioReceiptLog.open(":memory:", () => new Date());
    cleanups.push(() => log.close());
    const stop = StudioDeploymentStop.open(":memory:", log);
    const entered = stopRepairGate(), held = stopRepairGate(), detached = stopRepairGate();
    let later!: Promise<void>;
    const work = stop.withAdmission(async () => {
      later = detached.promise.then(() => { expect(() => stop.assertRunning()).toThrowError(expect.objectContaining(refusal)); });
      entered.release();
      await held.promise;
      expect(() => stop.assertRunning()).not.toThrow();
      expect(() => stop.admit()).toThrowError(expect.objectContaining(refusal));
      throw new Error("handler failed");
    });
    const rejected = expect(work).rejects.toThrow("handler failed");
    await entered.promise;
    const pending = stop.stop({ by: "operator" });
    expect(() => stop.assertRunning()).toThrowError(expect.objectContaining(refusal));
    held.release();
    await rejected;
    await pending;
    detached.release();
    await later;
    expect((await log.list()).receipts[0]?.detail).not.toHaveProperty("leasesOutstanding");
    await stop.resume({ by: "operator" });
    stop.admit()();
  });
});
