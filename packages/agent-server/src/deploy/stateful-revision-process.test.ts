// S5k: real server-parent processes and one file-backed SQLite store, never Docker or a provider.
// Execute on the cloud rig after building workspace dependencies. Expectations are not executed proof.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, beforeEach, vi } from "vitest";
import { mintRevisionControlCredential, revisionControlDigest } from "../serve/token.js";
import type { ActivationRequest, ControlRuntime } from "./revision-control-client.js";

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const CHILD = fileURLToPath(new URL("../../fixtures/revision-process-child.ts", import.meta.url));
const DEPLOYMENT = "revision-process-fixture";
const cleanups: Array<() => void | Promise<unknown>> = [];
const children: Array<() => Promise<void>> = [];
// Give process cleanup the same load-tolerant budget as the tests.
// These tests pin the default-on lifecycle: the variable is unset, whatever the ambient environment holds.
beforeEach(() => { vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", undefined as unknown as string); });
afterEach(async () => {
  vi.unstubAllEnvs();
  const errors: unknown[] = [];
  // Kill only process groups created by this test, including their project workers, before removing SQLite.
  for (const cleanup of [...children.splice(0).reverse(), ...cleanups.splice(0).reverse()]) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "Process fixture cleanup failed");
}, 180_000);

function own(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key] : undefined;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value.length) throw new Error("Invalid fixture text");
  return value;
}
function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("Invalid fixture number");
  return value;
}
function runtime(value: unknown): ControlRuntime {
  return { deploymentId: text(own(value, "deploymentId")), revision: number(own(value, "revision")),
    runtimeId: text(own(value, "runtimeId")), incarnation: text(own(value, "incarnation")) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function bounded<T>(promise: Promise<T>, description: string, ms = 12_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${description}`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function processFixture(root: string, bearer: string) {
  const child = spawn(process.execPath, ["--import", "tsx", CHILD], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)), detached: true,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: { PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, TMPDIR: root, LC_ALL: "C" }
  });
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-4096); });
  const inbox: unknown[] = [];
  const waiters = new Set<{ match: (message: unknown) => boolean; resolve: (message: unknown) => void; reject: (error: Error) => void }>();
  let failure: Error | undefined;
  const fail = (error: Error) => {
    failure = error;
    for (const waiter of waiters) waiter.reject(error);
    waiters.clear();
  };
  child.on("message", (message: unknown) => {
    if (own(message, "event") === "fixture-error") { fail(new Error("Child fixture failed")); return; }
    for (const waiter of waiters) {
      if (waiter.match(message)) { waiters.delete(waiter); waiter.resolve(message); return; }
    }
    if (inbox.length >= 256) { fail(new Error("Child IPC exceeded fixture bound")); return; }
    inbox.push(message);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once("exit", (code, signal) => {
      resolve({ code, signal });
      fail(new Error(`Child exited (${code ?? signal}): ${stderr.replaceAll(bearer, "[redacted]")}`));
    });
    child.once("error", () => {
      resolve({ code: null, signal: null });
      fail(new Error("Child could not start"));
    });
  });
  children.push(async () => {
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if (own(error, "code") !== "ESRCH") throw error; }
    }
    await bounded(exited, "child exit", 5_000);
  });
  async function take(match: (message: unknown) => boolean): Promise<unknown> {
    const index = inbox.findIndex(match);
    if (index >= 0) return inbox.splice(index, 1)[0];
    if (failure) throw failure;
    let pending!: Parameters<typeof waiters.add>[0];
    const result = new Promise<unknown>((resolve, reject) => {
      pending = { match, resolve, reject };
      waiters.add(pending);
    });
    try { return await bounded(result, "child IPC barrier"); }
    finally { waiters.delete(pending); }
  }
  let sequence = 0;
  async function rpc(action: string, payload: object = {}): Promise<unknown> {
    const id = ++sequence;
    const reply = take(message => own(message, "id") === id);
    child.send({ id, action, payload }, error => { if (error) fail(new Error("Child IPC send failed")); });
    const message = await reply;
    if (own(message, "ok") !== true) throw new Error("Fixture command failed");
    return own(message, "value");
  }
  const event = (name: string, runId?: string, afterSequence?: number) => take(message => own(message, "event") === name &&
    (runId === undefined || own(message, "runId") === runId) &&
    (afterSequence === undefined || Number(own(message, "sequence")) > afterSequence));
  const paused = await event("paused");
  const pid = number(own(paused, "pid"));
  expect(pid).toBe(child.pid);
  expect(pid).not.toBe(process.pid);
  return { pid, rpc, event, exited };
}
type Peer = Awaited<ReturnType<typeof processFixture>>;
type Boot = { url: string; controlUrl?: string; workerStarts: number; writableOpens: number; driver: string };
function boot(value: unknown): Boot {
  const controlUrl = own(value, "controlUrl");
  return { url: text(own(value, "url")), ...(controlUrl === undefined ? {} : { controlUrl: text(controlUrl) }),
    workerStarts: number(own(value, "workerStarts")), writableOpens: number(own(value, "writableOpens")), driver: text(own(value, "driver")) };
}

async function barrierProject(root: string) {
  const holds = new Map<string, ReturnType<typeof deferred<ServerResponse>>>();
  const hold = (key: string) => {
    let held = holds.get(key);
    if (held === undefined) { held = deferred<ServerResponse>(); holds.set(key, held); }
    return held;
  };
  const server = createServer((req, res) => {
    const url = Object.hasOwn(req, "url") ? req.url : undefined;
    if (url === undefined || !/^\/[12]\/[12]$/.test(url)) { res.writeHead(404).end(); return; }
    hold(url).resolve(res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No barrier address");
  const base = `http://127.0.0.1:${address.port}`;
  const projectPath = path.join(root, "project");
  await mkdir(projectPath);
  await writeFile(path.join(projectPath, "omega.studio.json"), JSON.stringify({
    name: DEPLOYMENT, entries: [{ id: "barrier", kind: "workflow", module: "./barrier.ts", export: "workflow" }]
  }));
  await writeFile(path.join(projectPath, "barrier.ts"), `
import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
let calls = 0;
const wait = tool({ name: "barrier", description: "Wait for the test's loopback release", inputSchema: {}, execute: async () => {
  const response = await fetch(${JSON.stringify(base)} + "/" + process.env.OMEGA_DEPLOY_REVISION + "/" + (++calls));
  if (!response.ok) throw new Error("Fixture barrier refused");
  return response.text();
} });
export const workflow = defineWorkflow({ id: "barrier", name: "Barrier", steps: [inputStep("input"), toolStep("wait", wait, { arguments: {} }), outputStep("final")] });
export const app = createOmega({ trace: new InMemoryTraceSink() });
`);
  return { projectPath, held: (key: string) => bounded(hold(key).promise, "workflow HTTP barrier") };
}
function admission(db: DatabaseSync) {
  return db.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(DEPLOYMENT);
}
function lease(db: DatabaseSync, identity: ControlRuntime) {
  return db.prepare("SELECT identity, sequence, expires_at, phase FROM studio_runtime_leases WHERE identity = ?").get(JSON.stringify(identity));
}
function row(db: DatabaseSync, id: string) { return db.prepare("SELECT * FROM studio_runs WHERE id = ?").get(id); }
function policy(db: DatabaseSync, id: string): unknown {
  const result = db.prepare("SELECT policy_json FROM studio_run_policies WHERE run_id = ?").get(id);
  return result === undefined ? undefined : JSON.parse(String(result.policy_json));
}
function snapshot(db: DatabaseSync, id: string) {
  return { row: row(db, id), policy: db.prepare("SELECT * FROM studio_run_policies WHERE run_id = ?").get(id),
    events: db.prepare("SELECT * FROM studio_run_events WHERE run_id = ? ORDER BY seq").all(id),
    notices: db.prepare("SELECT * FROM studio_run_notices WHERE run_id = ? ORDER BY notice_id").all(id),
    links: db.prepare("SELECT * FROM studio_run_links WHERE run_id = ?").all(id),
    webhooks: db.prepare("SELECT * FROM studio_run_webhooks WHERE run_id = ?").all(id) };
}
function schema(db: DatabaseSync) { return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all(); }
async function health(url: string) {
  const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3_000) });
  await response.arrayBuffer();
  return response.status;
}
async function control(target: Boot, bearer: string, action: "ready" | "activate" | "state", request?: ActivationRequest): Promise<unknown> {
  const source = new URL("./revision-control-client.ts", import.meta.url);
  if (target.controlUrl !== undefined && existsSync(fileURLToPath(source))) {
    const api = await import(/* @vite-ignore */ source.href) as { revisionControl?: typeof import("./revision-control-client.js").revisionControl };
    const call = own(api, "revisionControl");
    if (typeof call === "function") return (call as NonNullable<typeof api.revisionControl>)(target.controlUrl, bearer,
      { deploymentId: DEPLOYMENT, revision: 2 }, action, request, 5_000);
  }
  // The eager BASE has only serving health, not a fabricated acknowledgement or missing-export error.
  const response = await fetch(`${target.url}/health`, { signal: AbortSignal.timeout(3_000) });
  return response.json();
}
async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "revision-process-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const barrier = await barrierProject(root);
  const bearer = randomBytes(32).toString("hex");
  const storePath = path.join(root, "studio.sqlite");
  const old = await processFixture(root, bearer);
  // Managed control has its own per-revision credential; the serve bearer never authorizes it.
  const controlCredential = mintRevisionControlCredential();
  const config = { projectPath: barrier.projectPath, storePath, bearer, controlDigest: revisionControlDigest(controlCredential) };
  const active = boot(await old.rpc("start", { ...config, mode: "bootstrap", revision: 1, generation: 0 }));
  const db = new DatabaseSync(storePath, { readOnly: true });
  cleanups.push(() => db.close());
  const initial = admission(db);
  expect(initial?.generation).toBe(1); // On a pre-managed BASE this fails behaviorally, not on an import.
  const oldRuntime = runtime(JSON.parse(String(initial!.identity)));
  expect(oldRuntime).toMatchObject({ deploymentId: DEPLOYMENT, revision: 1 });
  expect(lease(db, oldRuntime)).toMatchObject({ phase: "active" });
  expect(Number(lease(db, oldRuntime)!.expires_at)).toBeGreaterThan(Date.now());
  const client = new StudioClient({ baseUrl: active.url, token: bearer });
  async function candidate(peer: Peer) {
    expect(peer.pid).not.toBe(old.pid);
    const prepared = boot(await peer.rpc("start", { ...config, mode: "candidate", revision: 2, generation: 1 }));
    const evidence = await control(prepared, controlCredential, "ready");
    const identity = own(evidence, "runtime");
    const candidateRuntime = identity === undefined
      ? { deploymentId: DEPLOYMENT, revision: 2, runtimeId: "eager-base", incarnation: "eager-base" }
      : runtime(identity);
    const request: ActivationRequest = { operationId: "process-cutover", runtime: candidateRuntime, expectedAdmissionGeneration: 1 };
    return { prepared, evidence, candidateRuntime, request };
  }
  return { root, bearer, controlCredential, barrier, old, active, db, initial, oldRuntime, client, candidate };
}
function expectNotice(db: DatabaseSync, runId: string, status: string, revision: number) {
  const notices = snapshot(db, runId).notices;
  expect(notices).toHaveLength(1);
  const body: unknown = JSON.parse(String(notices[0]!.body));
  expect(own(body, "run")).toMatchObject({ status, revision });
}

// Explicit per-test bounds allow 180 s for real child processes under load.
describe.sequential("two-process managed revision composition", () => {
  it("two processes preserve old running and queued work through preparation, then activate the candidate and drain the old owner", async () => {
    const f = await fixture();
    const thread = await f.client.createThread({ entryId: "barrier" });
    const running = await f.client.runOnThread(thread.id, { input: "first" }, { background: true });
    const firstHold = await f.barrier.held("/1/1");
    await f.old.event("running-barrier", running.id);
    const queued = await f.client.runOnThread(thread.id, { input: "second" }, { background: true });
    expect(queued.status).toBe("queued");
    expect(row(f.db, running.id)).toMatchObject({ status: "running", owner_pid: f.old.pid, owner_runtime: JSON.stringify(f.oldRuntime), attempt: 1 });
    expect(own(own(policy(f.db, queued.id), "queuedBy"), "runtime")).toEqual(f.oldRuntime);
    expect(snapshot(f.db, running.id).events.length).toBeGreaterThan(0);
    expect(JSON.parse(String(row(f.db, running.id)!.checkpoints_json)).length).toBeGreaterThan(0);
    const before = { running: snapshot(f.db, running.id), queued: snapshot(f.db, queued.id), schema: schema(f.db) };
    expect(before.running.notices).toEqual([]);
    expect(before.queued.notices).toEqual([]);
    const next = await processFixture(f.root, f.bearer);
    const c = await f.candidate(next);
    // These precede any activation call, so an eager BASE reaches real behavioral assertions.
    expect.soft(c.prepared.workerStarts).toBe(1); // default-on: the staged start loads the project code once and parks; writableOpens stays 0
    expect.soft(c.prepared.writableOpens).toBe(0);
    const applicationStatus = await fetch(`${c.prepared.url}/studio/v1/runs`, {
      method: "POST", headers: { authorization: `Bearer ${f.bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ entry: "barrier", input: "not admitted", afterSeconds: 3600 }), signal: AbortSignal.timeout(3_000)
    }).then(async response => { await response.arrayBuffer(); return response.status; }, () => 0);
    expect.soft([0, 503]).toContain(applicationStatus);
    expect(c.prepared.workerStarts).toBe(1); // the one staged (parked) code load
    expect(c.evidence).toMatchObject({ phase: "prepared", runtime: c.candidateRuntime });
    expect(admission(f.db)).toEqual(f.initial);
    expect(lease(f.db, c.candidateRuntime)).toBeUndefined();
    expect({ running: snapshot(f.db, running.id), queued: snapshot(f.db, queued.id), schema: schema(f.db) }).toEqual(before);
    expect(await health(f.active.url)).toBe(200);

    const [receipt, duplicate] = await Promise.all([
      control(c.prepared, f.controlCredential, "activate", c.request), control(c.prepared, f.controlCredential, "activate", { ...c.request })
    ]);
    expect(receipt).toEqual({ phase: "active", operationId: c.request.operationId, runtime: c.candidateRuntime, committedAdmissionGeneration: 2 });
    expect(duplicate).toEqual(receipt);
    expect(await control(c.prepared, f.controlCredential, "activate", c.request)).toEqual(receipt);
    await expect(control(c.prepared, f.controlCredential, "activate", { ...c.request, expectedAdmissionGeneration: 0 })).rejects.toThrow();
    expect(admission(f.db)).toEqual({ generation: 2, identity: JSON.stringify(c.candidateRuntime) });
    expect(lease(f.db, f.oldRuntime)?.phase).toBe("draining");
    expect(lease(f.db, c.candidateRuntime)?.phase).toBe("active");
    expect(await health(c.prepared.url)).toBe(200);
    expect({ running: snapshot(f.db, running.id), queued: snapshot(f.db, queued.id), schema: schema(f.db) }).toEqual(before);
    const accepted = f.db.prepare("SELECT id FROM studio_runs ORDER BY id").all();
    await expect(f.client.run({ entry: "barrier", input: "fresh" }, { background: true })).rejects.toThrow();
    await expect(f.client.run({ entry: "barrier", input: "delayed", afterSeconds: 3600 }, { background: true })).rejects.toThrow();
    expect(f.db.prepare("SELECT id FROM studio_runs ORDER BY id").all()).toEqual(accepted);
    const candidateClient = new StudioClient({ baseUrl: c.prepared.url, token: f.bearer });
    const fresh = await candidateClient.run({ entry: "barrier", input: "candidate" }, { background: true });
    const candidateHold = await f.barrier.held("/2/1");
    await next.event("running-barrier", fresh.id);
    expect(row(f.db, fresh.id)).toMatchObject({ owner_pid: next.pid, owner_runtime: JSON.stringify(c.candidateRuntime) });
    candidateHold.end("candidate released");
    expect(await next.event("settled", fresh.id)).toMatchObject({ coreId: fresh.id, coreStatus: "succeeded" });

    await f.old.rpc("close"); // The real managed lifecycle drains before closing/revoking.
    expect(await f.old.rpc("inspect")).toMatchObject({ closing: true, closed: false });
    firstHold.end("first released");
    const secondHold = await f.barrier.held("/1/2");
    await f.old.event("running-barrier", queued.id);
    expect(await f.old.event("settled", running.id)).toMatchObject({ coreId: running.id, coreStatus: "succeeded" });
    expect(row(f.db, queued.id)).toMatchObject({ id: queued.id, status: "running", owner_pid: f.old.pid,
      owner_runtime: JSON.stringify(f.oldRuntime), attempt: 1 });
    expect(lease(f.db, f.oldRuntime)?.phase).toBe("draining");
    const drainingSequence = Number(lease(f.db, f.oldRuntime)!.sequence);
    await f.old.event("renewed", undefined, drainingSequence); // Real renewal timer, IPC barrier, no sleeps.
    expect(Number(lease(f.db, f.oldRuntime)!.sequence)).toBeGreaterThan(drainingSequence);
    expect(Number(lease(f.db, f.oldRuntime)!.expires_at)).toBeGreaterThan(Date.now());
    expect(lease(f.db, f.oldRuntime)?.phase).toBe("draining");
    expect(await f.old.rpc("inspect")).toMatchObject({ closed: false });
    secondHold.end("second released");
    expect(await f.old.event("settled", queued.id)).toMatchObject({ coreId: queued.id, coreStatus: "succeeded" });
    await f.old.event("closed");
    expect(await bounded(f.old.exited, "old drained exit")).toEqual({ code: 0, signal: null });
    for (const id of [running.id, queued.id]) {
      expect(row(f.db, id)).toMatchObject({ id, status: "succeeded", attempt: 1 });
      expectNotice(f.db, id, "succeeded", 1);
    }
    expect(lease(f.db, f.oldRuntime)?.phase).toBe("revoked");
    expect(admission(f.db)).toEqual({ generation: 2, identity: JSON.stringify(c.candidateRuntime) });
    expect(await health(c.prepared.url)).toBe(200);
  }, 180_000);

  it("candidate startup performs no recovery even when a legacy owner PID collides with the candidate process", async () => {
    const f = await fixture();
    const next = await processFixture(f.root, f.bearer); // Paused before any startup, PID is real.
    await f.old.rpc("seed-legacy", { pid: next.pid });
    const before = { running: snapshot(f.db, "legacy-running"), queued: snapshot(f.db, "legacy-queued"), schema: schema(f.db) };
    expect(before.running.row).toMatchObject({ status: "running", owner_pid: next.pid });
    expect(before.queued.row?.status).toBe("queued");
    expect(before.running.notices).toEqual([]);
    expect(before.queued.notices).toEqual([]);
    const c = await f.candidate(next);
    expect.soft(snapshot(f.db, "legacy-running")).toEqual(before.running);
    expect.soft(snapshot(f.db, "legacy-queued")).toEqual(before.queued);
    expect.soft(c.prepared.workerStarts).toBe(1); // the one staged (parked) code load; no writable open, no recovery
    expect.soft(c.prepared.writableOpens).toBe(0);
    expect(schema(f.db)).toEqual(before.schema);
    expect(admission(f.db)).toEqual(f.initial);
    expect(lease(f.db, c.candidateRuntime)).toBeUndefined();
    expect(await health(f.active.url)).toBe(200);
  }, 180_000);

  it("managed queued recovery uses lease identity rather than a colliding PID after activation", async () => {
    const f = await fixture();
    const queued = await f.client.run({ entry: "barrier", input: "later", afterSeconds: 3600 }, { background: true });
    expect(queued.status).toBe("queued");
    const next = await processFixture(f.root, f.bearer);
    await f.old.rpc("collide-queue", { runId: queued.id, pid: next.pid });
    expect(own(policy(f.db, queued.id), "queuedBy")).toMatchObject({ pid: next.pid, server: "other-pid-namespace", runtime: f.oldRuntime });
    const before = snapshot(f.db, queued.id);
    const c = await f.candidate(next);
    expect(snapshot(f.db, queued.id)).toEqual(before);
    expect(await control(c.prepared, f.controlCredential, "activate", c.request)).toMatchObject({ phase: "active", committedAdmissionGeneration: 2 });
    expect(snapshot(f.db, queued.id)).toEqual(before);
    expect(lease(f.db, f.oldRuntime)?.phase).toBe("draining");
    expect(await next.rpc("sweep")).toEqual([]);
    expect(snapshot(f.db, queued.id)).toEqual(before);
    // Revoke that exact lease, not a PID. A failed notice insert must roll back the queue cancellation.
    await f.old.rpc("revoke-queue-owner", { runId: queued.id });
    const revoked = lease(f.db, f.oldRuntime);
    expect(revoked?.phase).toBe("revoked");
    await next.rpc("refuse-notice");
    await expect(next.rpc("sweep")).rejects.toThrow("Fixture command failed");
    expect(snapshot(f.db, queued.id)).toEqual(before);
    expect(lease(f.db, f.oldRuntime)).toEqual(revoked);
    await next.rpc("allow-notice");
    expect(await next.rpc("sweep")).toEqual([queued.id]);
    expect(row(f.db, queued.id)?.status).toBe("cancelled");
    expectNotice(f.db, queued.id, "cancelled", 1);
    const recovered = snapshot(f.db, queued.id);
    expect(await next.rpc("sweep")).toEqual([]);
    expect(snapshot(f.db, queued.id)).toEqual(recovered);
    expect(admission(f.db)).toEqual({ generation: 2, identity: JSON.stringify(c.candidateRuntime) });
  }, 180_000);
});
