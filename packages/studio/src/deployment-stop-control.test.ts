// Run control (omega.run-control/v1) on the deployment stop routes: every answer carries its RunControlRecord.
// Deterministic fixtures and real HTTP/SQLite. No provider or external network is used.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type RunControlRecord, type StudioReceiptList } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle, type StudioServerOptions } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";
import { writeDeploymentControl } from "./store/revision-control.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";
import type { StudioProject } from "./project/types.js";

const MESSAGE = "This deployment is stopped; new work is refused until it is resumed";
const stoppedBy = (display: string) =>
  `This deployment is stopped by ${display}; it answers again after a resume (omega deploy start, or POST /studio/v1/deployment/resume).`;
const YOU = { kind: "user", display: "you" };
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "e", source: "input", target: "final" }]
};
const gatedFlow: AgentWorkflow = {
  id: "gated", name: "Gated", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "answer", kind: "agent", config: { agentId: "agent" } }, { id: "final", kind: "output" }],
  edges: [{ id: "a", source: "input", target: "answer" }, { id: "b", source: "answer", target: "final" }]
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function directory() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-deployment-control-"));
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
  const model = functionModel({ id: "control-gated-deterministic", respond: async () => { entered(); await opened; return "answered"; } });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const agents = [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }];
  const project: StudioProject = {
    name: "control-fixture", root: dir, source: "manifest", secretValues: [],
    entries: [echo, gatedFlow].map((workflow) => ({
      id: workflow.id, kind: "workflow", label: workflow.name, source: { module: "./fixture.ts", export: "workflow" },
      body: { workflow, agents: [], tools: [], fixture: { workflow, runnerOptions: workflow === echo ? {} : { runtime, agents } } }
    }))
  };
  let server: StudioServerHandle;
  try { server = await startStudioServer({ project, devStore, ...options }); } catch (error) { devStore.close(); throw error; }
  let closed = false;
  const close = async () => { if (closed) return; closed = true; release(); await server.close(); devStore.close(); };
  cleanups.push(close);
  const post = async (route: string, body: unknown = {}) => {
    const response = await fetch(`${server.url}${route}`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const get = async (route: string) => {
    const response = await fetch(`${server.url}${route}`, { headers: { authorization: `Bearer ${server.token}` } });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { dir, devStore, server, close, release, started, post, get, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
}
const receipts = (client: StudioClient) => client.send<StudioReceiptList>("GET", "/studio/v1/receipts");
const record = (fields: Partial<RunControlRecord> & Pick<RunControlRecord, "action" | "at" | "result">) =>
  ({ schema: "omega.run-control/v1", scope: "deployment", target: "local", actor: YOU, ...fields });

describe("deployment stop answers a run-control record", () => {
  it("records an applied stop, answers a repeated stop as a noop, and reads the last applied record back", async () => {
    const { server, post, get } = await start();
    const heard: RunControlRecord[] = [];
    server.deploymentStop.onControl((control) => heard.push(control));
    const first = await post("/studio/v1/deployment/stop", { reason: "maintenance" });
    expect(first.status).toBe(200);
    const at = first.body.stopped.at as string;
    expect(first.body).toEqual({
      stopped: { at, by: "local", reason: "maintenance", cancelInFlight: false },
      control: record({ action: "stop", reason: "maintenance", at, result: { status: "applied" }, version: 1 })
    });
    const again = await post("/studio/v1/deployment/stop", { reason: "again" });
    expect(again.body).toEqual({ stopped: first.body.stopped, control: record({ action: "stop", reason: "again", at, result: { status: "noop" }, version: 1 }) });
    expect((await get("/studio/v1/deployment/stop")).body).toEqual(first.body);
    expect(server.deploymentStop.lastControl()).toEqual(first.body.control);
    expect(heard).toEqual([first.body.control]);
  });

  it("adds the DEPLOY_STOPPED refusal to the 503 and keeps its code and message", async () => {
    const { post } = await start();
    await post("/studio/v1/deployment/stop", {});
    const refused = await post("/studio/v1/runs", { entry: "echo", input: 1 });
    expect(refused.status).toBe(503);
    expect(refused.body).toEqual({ error: { code: "deployment_stopped", message: MESSAGE,
      details: { refusal: { kind: "state", code: "DEPLOY_STOPPED", message: stoppedBy("you") } } } });
  });

  it("lists the runs an emergency stop cancelled, on the answer and on the onControl record", async () => {
    const { server, client, post, started } = await start();
    const heard: RunControlRecord[] = [];
    server.deploymentStop.onControl((control) => heard.push(control));
    const thread = await client.createThread({ entryId: "gated" });
    const tail = await client.runOnThread(thread.id, { input: "hold" }, { background: true });
    await started;
    const stopped = await post("/studio/v1/deployment/stop", { cancelInFlight: true, reason: "incident" });
    expect(stopped.status).toBe(200);
    expect(stopped.body.control).toEqual(record({ action: "emergency_stop", reason: "incident", at: stopped.body.stopped.at,
      result: { status: "applied", affected: [{ runId: tail.id, from: "running", to: "cancelled" }] }, version: 1 }));
    expect(heard).toEqual([stopped.body.control]);
    expect((await client.getRun(tail.id)).status).toBe("cancelled");
  });

  it("escalates an admission stop to an emergency stop: cancels in-flight work, persists it and writes its receipt", async () => {
    const { dir, server, client, post, started, close } = await start();
    const heard: RunControlRecord[] = [];
    server.deploymentStop.onControl((control) => heard.push(control));
    const thread = await client.createThread({ entryId: "gated" });
    const tail = await client.runOnThread(thread.id, { input: "hold" }, { background: true });
    await started;
    const plain = await post("/studio/v1/deployment/stop", {});
    expect(plain.body.control).toMatchObject({ action: "stop", result: { status: "applied" }, version: 1 });
    expect((await client.getRun(tail.id)).status).toBe("running");
    const escalated = await post("/studio/v1/deployment/stop", { cancelInFlight: true, reason: "escalate" });
    expect(escalated.status).toBe(200);
    expect(escalated.body.stopped).toMatchObject({ by: "local", reason: "escalate", cancelInFlight: true });
    expect(escalated.body.control).toEqual(record({ action: "emergency_stop", reason: "escalate", at: escalated.body.stopped.at,
      result: { status: "applied", affected: [{ runId: tail.id, from: "running", to: "cancelled" }] }, version: 2 }));
    expect((await client.getRun(tail.id)).status).toBe("cancelled");
    const stops = (await receipts(client)).receipts.filter((receipt) => receipt.action === "deployment.stop");
    expect(stops).toHaveLength(2);
    expect(stops[0]).toMatchObject({ actor: "local", operationId: "stopDeployment", detail: { reason: "escalate", cancelInFlight: true, cancelled: 1 } });
    const repeated = await post("/studio/v1/deployment/stop", { cancelInFlight: true });
    expect(repeated.body.control).toMatchObject({ action: "emergency_stop", result: { status: "noop" }, version: 2 });
    expect(heard.map((control) => control.action)).toEqual(["stop", "emergency_stop"]);
    await close();
    const reopened = await start(dir);
    expect(reopened.server.deploymentStop.state().stopped).toMatchObject({ cancelInFlight: true, reason: "escalate" });
  });

  it("answers resume with its record, a noop when running, and refuses a stale version with RUNCTL_VERSION_STALE", async () => {
    const { server, post, get } = await start();
    const heard: RunControlRecord[] = [];
    server.deploymentStop.onControl((control) => heard.push(control));
    const idle = await post("/studio/v1/deployment/resume", {});
    expect(idle.body).toEqual({ stopped: null, control: record({ action: "resume", at: idle.body.control.at, result: { status: "noop" }, version: 0 }) });
    await post("/studio/v1/deployment/stop", {});
    const resumed = await post("/studio/v1/deployment/resume", { reason: "all clear" });
    expect(resumed.body).toEqual({ stopped: null, control: record({ action: "resume", reason: "all clear", at: resumed.body.control.at, result: { status: "applied" }, version: 2 }) });
    expect(new Date(resumed.body.control.at).toISOString()).toBe(resumed.body.control.at);
    expect((await get("/studio/v1/deployment/stop")).body).toEqual(resumed.body);
    await post("/studio/v1/deployment/stop", {});
    const stale = await post("/studio/v1/deployment/resume", { version: 2 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({ code: "invalid_request", details: { refusal: { kind: "state", code: "RUNCTL_VERSION_STALE" }, version: 3 } });
    expect((await get("/studio/v1/deployment/stop")).body.stopped).not.toBeNull();
    expect((await post("/studio/v1/deployment/resume", { version: "3" })).status).toBe(400);
    const current = await post("/studio/v1/deployment/resume", { version: 3 });
    expect(current.body.control).toMatchObject({ action: "resume", result: { status: "applied" }, version: 4 });
    expect(heard.map((control) => [control.action, control.version])).toEqual([["stop", 1], ["resume", 2], ["stop", 3], ["resume", 4]]);
  });

  it("drops a body actor and logs it, and refuses an invalid reason on the reason field", async () => {
    const { post } = await start();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const stopped = await post("/studio/v1/deployment/stop", { by: "body-actor", actor: { kind: "operator", display: "spoof" } });
    expect(stopped.status).toBe(200);
    expect(stopped.body.stopped.by).toBe("local");
    expect(stopped.body.control.actor).toEqual(YOU);
    expect(warn).toHaveBeenCalledWith("run_control_body_actor_ignored", { operationId: "stopDeployment" });
    const resumed = await post("/studio/v1/deployment/resume", { actor: "spoof" });
    expect(resumed.body.control.actor).toEqual(YOU);
    expect(warn).toHaveBeenCalledWith("run_control_body_actor_ignored", { operationId: "resumeDeployment" });
    for (const route of ["stop", "resume"]) {
      const refused = await post(`/studio/v1/deployment/${route}`, { reason: "line\nbreak" });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatchObject({ code: "invalid_request", details: { field: "reason" } });
    }
    expect((await post("/studio/v1/deployment/stop", { reason: "x".repeat(281) })).body.error.details).toEqual({ field: "reason" });
  });
});

describe("deployment stop records with revision overlap", () => {
  const DEPLOYMENT = "control-deployment";
  const one: RuntimeIdentity = { deploymentId: DEPLOYMENT, revision: 1, runtimeId: "one", incarnation: "boot-1" };
  const two: RuntimeIdentity = { ...one, revision: 2, runtimeId: "two", incarnation: "boot-2" };

  it("targets the deployment id, carries the shared version, and marks the peer-stale resume RUNCTL_VERSION_STALE", async () => {
    vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", "1");
    const dir = await directory();
    const location = path.join(dir, "studio.sqlite");
    const storeA = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 1 } });
    cleanups.push(() => storeA.close());
    const storeB = await StudioDevStore.open({ location, runEvents: { environment: "preview", revision: 2 } });
    cleanups.push(() => storeB.close());
    storeA.revisionOwnership.register(one, 300_000);
    expect(storeA.revisionOwnership.activate(one, 0, 1)).toBe(1);
    const handle = await startStudioServer({ fixture: { workflow: echo, app: { async runWorkflow(): Promise<never> { throw new Error("must not execute"); }, async resumeWorkflow(): Promise<never> { throw new Error("must not resume"); } } }, devStore: storeA, runtime: one, revisionDigest: "sha256:code" });
    cleanups.push(() => handle.close());
    storeB.revisionOwnership.register(two, 300_000);
    expect(storeB.revisionOwnership.activate(two, 1, 1)).toBe(2);
    const client = new StudioClient({ baseUrl: handle.url, token: handle.token });
    const stopped = await client.send<Record<string, any>>("POST", "/studio/v1/deployment/stop", { reason: "first" });
    expect(stopped.control).toMatchObject({ scope: "deployment", target: DEPLOYMENT, action: "stop", result: { status: "applied" }, version: 1 });
    expect(writeDeploymentControl(storeB.sqlite, { deploymentId: DEPLOYMENT, runtime: two, expectedVersion: 1, mode: "running", actor: "peer" })).toMatchObject({ written: true });
    expect(writeDeploymentControl(storeB.sqlite, { deploymentId: DEPLOYMENT, runtime: two, expectedVersion: 2, mode: "stopped", actor: "peer" })).toEqual({ written: true, version: 3 });
    const stale = await client.send("POST", "/studio/v1/deployment/resume", {}).catch((error: unknown) => error);
    expect(stale).toMatchObject({ status: 409, code: "invalid_request", details: { refusal: { kind: "state", code: "RUNCTL_VERSION_STALE" } } });
  });
});
