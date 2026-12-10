// The two-process managed revision cutover on a Postgres run store: real server-parent processes that share one Postgres
// schema, never Docker or a provider. The Postgres case runs only when OMEGA_TEST_POSTGRES_URL names a database (CI's
// convention); without it the case is reported skipped, never green. The URL is never printed.
// Execute on the cloud rig after building workspace dependencies. Expectations are not executed proof.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mintRevisionControlCredential, revisionControlDigest } from "../serve/token.js";
import type { ActivationRequest, ControlRuntime } from "./revision-control-client.js";

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const CHILD = fileURLToPath(new URL("../../fixtures/revision-process-child-run-store-url.ts", import.meta.url));
const DEPLOYMENT = "revision-process-fixture";
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = "omega_studio";
const cleanups: Array<() => void | Promise<unknown>> = [];
const children: Array<() => Promise<void>> = [];
// These tests pin the default-on lifecycle: the variable is unset, whatever the ambient environment holds.
beforeEach(() => { vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", undefined as unknown as string); });
afterEach(async () => {
  vi.unstubAllEnvs();
  const errors: unknown[] = [];
  // Kill only process groups created by this test, including their project workers, before dropping the schema.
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
/** Polls Postgres (the child no longer reports store writes over IPC) until `read` answers a value, within a bound. */
async function until<T>(description: string, read: () => Promise<T | undefined>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${description}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

type Pool = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> };
function openPool(): Pool {
  const { Pool: PgPool } = createRequire(new URL("../../../studio/package.json", import.meta.url))("pg") as { Pool: new (config: object) => Pool };
  return new PgPool({ connectionString: url, max: 2, options: `-c search_path=${SCHEMA}` });
}
async function dropSchema(): Promise<void> {
  const testing = await import("@omega/studio/testing") as Record<string, unknown>;
  if (typeof testing.dropPostgresStudioRunStoreSchema !== "function") throw new Error("@omega/studio/testing does not expose the Postgres run store");
  await (testing.dropPostgresStudioRunStoreSchema as (url: string, schema: string) => Promise<void>)(url!, SCHEMA);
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
    if (own(message, "ok") !== true) throw new Error(`Fixture command failed: ${String(own(message, "error"))}`);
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

async function admission(db: Pool) {
  return (await db.query("SELECT generation, identity FROM studio_admission WHERE deployment_id = $1", [DEPLOYMENT])).rows[0];
}
async function lease(db: Pool, identity: ControlRuntime) {
  return (await db.query("SELECT identity, sequence, expires_at, phase FROM studio_runtime_leases WHERE identity = $1", [JSON.stringify(identity)])).rows[0];
}
async function row(db: Pool, id: string) { return (await db.query("SELECT * FROM studio_runs WHERE id = $1", [id])).rows[0]; }
/** The accepted-work ledger row a queued run waits in (the Postgres home of the queue policy and its queuing owner). */
async function work(db: Pool, id: string) {
  return (await db.query("SELECT deployment_id, runtime_identity, admitted_generation, revision_digest, state FROM studio_revision_work WHERE run_id = $1", [id])).rows[0];
}
async function snapshot(db: Pool, id: string) {
  const all = (table: string, order: string) => db.query(`SELECT * FROM ${table} WHERE run_id = $1 ORDER BY ${order}`, [id]).then(result => result.rows);
  return { row: await row(db, id), work: await work(db, id), events: await all("studio_run_events", "seq"),
    notices: await all("studio_run_notices", "notice_id"), links: await all("studio_run_links", "run_id"), webhooks: await all("studio_run_webhooks", "run_id") };
}
async function schema(db: Pool) {
  return { columns: (await db.query("SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema = $1 ORDER BY table_name, ordinal_position", [SCHEMA])).rows,
    indexes: (await db.query("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY tablename, indexname", [SCHEMA])).rows };
}
async function runIds(db: Pool) { return (await db.query("SELECT id FROM studio_runs ORDER BY id")).rows; }
async function runStatus(db: Pool, id: string, status: string) {
  const current = await row(db, id);
  return current?.status === status ? current : undefined;
}
/** The workflow's barrier step has started: the run row is running and its event log holds the started step. */
async function stepStarted(db: Pool, id: string) {
  const events = (await db.query("SELECT event_json FROM studio_run_events WHERE run_id = $1 ORDER BY seq", [id])).rows;
  const started = events.some(item => { const event = JSON.parse(String(item.event_json)) as unknown; return own(event, "kind") === "workflow.step.started" && own(event, "nodeId") === "wait"; });
  return started && (await row(db, id))?.status === "running" ? true : undefined;
}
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
  // An eager driver has only serving health, not a fabricated acknowledgement or missing-export error.
  const response = await fetch(`${target.url}/health`, { signal: AbortSignal.timeout(3_000) });
  return response.json();
}
async function fixture(options: { readonly revisionDigest?: string } = {}) {
  await dropSchema();
  cleanups.push(() => dropSchema());
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "revision-process-run-store-url-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const barrier = await barrierProject(root);
  const bearer = randomBytes(32).toString("hex");
  const storePath = path.join(root, "studio.sqlite");
  const old = await processFixture(root, bearer);
  // Managed control has its own per-revision credential; the serve bearer never authorizes it.
  const controlCredential = mintRevisionControlCredential();
  const config = { projectPath: barrier.projectPath, storePath, bearer, controlDigest: revisionControlDigest(controlCredential), runStoreUrl: url!,
    ...(options.revisionDigest === undefined ? {} : { revisionDigest: options.revisionDigest }) };
  const active = boot(await old.rpc("start", { ...config, mode: "bootstrap", revision: 1, generation: 0 }));
  const db = openPool();
  cleanups.push(() => db.end());
  const initial = await admission(db);
  expect(initial?.generation).toBe(1);
  const oldRuntime = runtime(JSON.parse(String(initial!.identity)));
  expect(oldRuntime).toMatchObject({ deploymentId: DEPLOYMENT, revision: 1 });
  expect(await lease(db, oldRuntime)).toMatchObject({ phase: "active" });
  expect(Number((await lease(db, oldRuntime))!.expires_at)).toBeGreaterThan(Date.now());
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
async function expectNotice(db: Pool, runId: string, status: string, revision: number) {
  const notices = (await snapshot(db, runId)).notices;
  expect(notices).toHaveLength(1);
  const body: unknown = JSON.parse(String(notices[0]!.body));
  expect(own(body, "run")).toMatchObject({ status, revision });
}
/** The process is still running after a short wait: its drain is not complete. */
async function stillAlive(exited: Promise<unknown>): Promise<boolean> {
  return await Promise.race([exited.then(() => false), new Promise<boolean>(resolve => setTimeout(() => resolve(true), 1_500))]);
}

// Explicit per-test bounds allow 180 s for real child processes under load.
describe.skipIf(url === undefined || url === "")("two-process managed revision composition on a Postgres run store (OMEGA_TEST_POSTGRES_URL)", () => {
  it("two processes preserve old running and queued work through preparation, then activate the candidate and drain the old owner", async () => {
    const f = await fixture();
    const thread = await f.client.createThread({ entryId: "barrier" });
    const running = await f.client.runOnThread(thread.id, { input: "first" }, { background: true });
    const firstHold = await f.barrier.held("/1/1");
    await until("the running barrier step in Postgres", () => stepStarted(f.db, running.id));
    const queued = await f.client.runOnThread(thread.id, { input: "second" }, { background: true });
    expect(queued.status).toBe("queued");
    expect(await row(f.db, running.id)).toMatchObject({ status: "running", owner_pid: f.old.pid, owner_runtime: JSON.stringify(f.oldRuntime), attempt: 1 });
    expect(await work(f.db, queued.id)).toMatchObject({ runtime_identity: JSON.stringify(f.oldRuntime), state: "queued" });
    expect((await snapshot(f.db, running.id)).events.length).toBeGreaterThan(0);
    expect(JSON.parse(String((await row(f.db, running.id))!.checkpoints_json)).length).toBeGreaterThan(0);
    const before = { running: await snapshot(f.db, running.id), queued: await snapshot(f.db, queued.id), schema: await schema(f.db) };
    expect(before.running.notices).toEqual([]);
    expect(before.queued.notices).toEqual([]);
    const next = await processFixture(f.root, f.bearer);
    const c = await f.candidate(next);
    // These precede any activation call, so an eager driver reaches real behavioral assertions.
    expect.soft(c.prepared.workerStarts).toBe(1); // default-on: the staged start loads the project code once and parks
    const applicationStatus = await fetch(`${c.prepared.url}/studio/v1/runs`, {
      method: "POST", headers: { authorization: `Bearer ${f.bearer}`, "content-type": "application/json" },
      body: JSON.stringify({ entry: "barrier", input: "not admitted", afterSeconds: 3600 }), signal: AbortSignal.timeout(3_000)
    }).then(async response => { await response.arrayBuffer(); return response.status; }, () => 0);
    expect.soft([0, 503]).toContain(applicationStatus);
    expect(c.prepared.workerStarts).toBe(1); // the one staged (parked) code load
    expect(c.evidence).toMatchObject({ phase: "prepared", runtime: c.candidateRuntime });
    expect(await admission(f.db)).toEqual(f.initial);
    expect(await lease(f.db, c.candidateRuntime)).toBeUndefined();
    expect({ running: await snapshot(f.db, running.id), queued: await snapshot(f.db, queued.id), schema: await schema(f.db) }).toEqual(before);
    expect(await health(f.active.url)).toBe(200);

    const [receipt, duplicate] = await Promise.all([
      control(c.prepared, f.controlCredential, "activate", c.request), control(c.prepared, f.controlCredential, "activate", { ...c.request })
    ]);
    expect(receipt).toEqual({ phase: "active", operationId: c.request.operationId, runtime: c.candidateRuntime, committedAdmissionGeneration: 2 });
    expect(duplicate).toEqual(receipt);
    expect(await control(c.prepared, f.controlCredential, "activate", c.request)).toEqual(receipt);
    await expect(control(c.prepared, f.controlCredential, "activate", { ...c.request, expectedAdmissionGeneration: 0 })).rejects.toThrow();
    expect(await admission(f.db)).toEqual({ generation: 2, identity: JSON.stringify(c.candidateRuntime) });
    expect((await lease(f.db, f.oldRuntime))?.phase).toBe("draining");
    expect((await lease(f.db, c.candidateRuntime))?.phase).toBe("active");
    expect(await health(c.prepared.url)).toBe(200);
    expect({ running: await snapshot(f.db, running.id), queued: await snapshot(f.db, queued.id), schema: await schema(f.db) }).toEqual(before);
    const accepted = await runIds(f.db);
    await expect(f.client.run({ entry: "barrier", input: "fresh" }, { background: true })).rejects.toThrow();
    await expect(f.client.run({ entry: "barrier", input: "delayed", afterSeconds: 3600 }, { background: true })).rejects.toThrow();
    expect(await runIds(f.db)).toEqual(accepted);
    const candidateClient = new StudioClient({ baseUrl: c.prepared.url, token: f.bearer });
    const fresh = await candidateClient.run({ entry: "barrier", input: "candidate" }, { background: true });
    const candidateHold = await f.barrier.held("/2/1");
    await until("the candidate's barrier step in Postgres", () => stepStarted(f.db, fresh.id));
    expect(await row(f.db, fresh.id)).toMatchObject({ owner_pid: next.pid, owner_runtime: JSON.stringify(c.candidateRuntime) });
    candidateHold.end("candidate released");
    await until("the candidate's run settled in Postgres", () => runStatus(f.db, fresh.id, "succeeded"));

    await f.old.rpc("close"); // The real managed lifecycle drains before closing/revoking.
    expect(await f.old.rpc("inspect")).toMatchObject({ closing: true, closed: false });
    // Drain is not complete while the old revision owns a running run in Postgres: the process stays up.
    expect((await row(f.db, running.id))?.status).toBe("running");
    expect(await stillAlive(f.old.exited)).toBe(true);
    firstHold.end("first released");
    const secondHold = await f.barrier.held("/1/2");
    await until("the queued run's barrier step in Postgres", () => stepStarted(f.db, queued.id));
    await until("the first old run settled in Postgres", () => runStatus(f.db, running.id, "succeeded"));
    expect(await row(f.db, queued.id)).toMatchObject({ id: queued.id, status: "running", owner_pid: f.old.pid,
      owner_runtime: JSON.stringify(f.oldRuntime), attempt: 1 });
    expect((await lease(f.db, f.oldRuntime))?.phase).toBe("draining");
    expect(await stillAlive(f.old.exited)).toBe(true); // still owns the running queued run
    const drainingSequence = Number((await lease(f.db, f.oldRuntime))!.sequence);
    await until("a draining renewal in Postgres", async () => Number((await lease(f.db, f.oldRuntime))!.sequence) > drainingSequence ? true : undefined);
    expect(Number((await lease(f.db, f.oldRuntime))!.expires_at)).toBeGreaterThan(Date.now());
    expect((await lease(f.db, f.oldRuntime))?.phase).toBe("draining");
    expect(await f.old.rpc("inspect")).toMatchObject({ closed: false });
    secondHold.end("second released");
    await until("the queued old run settled in Postgres", () => runStatus(f.db, queued.id, "succeeded"));
    await f.old.event("closed");
    expect(await bounded(f.old.exited, "old drained exit")).toEqual({ code: 0, signal: null });
    for (const id of [running.id, queued.id]) {
      expect(await row(f.db, id)).toMatchObject({ id, status: "succeeded", attempt: 1 });
      await expectNotice(f.db, id, "succeeded", 1);
    }
    expect((await lease(f.db, f.oldRuntime))?.phase).toBe("revoked");
    expect(await admission(f.db)).toEqual({ generation: 2, identity: JSON.stringify(c.candidateRuntime) });
    expect(await health(c.prepared.url)).toBe(200);
  }, 180_000);
  it("a queued run on a managed revision is adopted by a same-code candidate across a cutover", async () => {
    // The digest the managed local deployer gives every revision container built from this code (looked up at run time so the
    // tests-only commit fails by assertion, not at collection).
    const source = new URL("./revision-digest.ts", import.meta.url);
    const api = existsSync(fileURLToPath(source)) ? await import(/* @vite-ignore */ source.href) as Record<string, unknown> : undefined;
    expect(own(api, "revisionCodeDigest"), "revisionCodeDigest export").toBeTypeOf("function");
    const digestOf = own(api, "revisionCodeDigest") as (identity: { contentSha256: string; runtimeId: string }) => string;
    const code = { contentSha256: createHash("sha256").update("the project's files").digest("hex"), runtimeId: `sha256:${"1".repeat(64)}` };
    const digest = digestOf(code);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(digestOf({ ...code })).toBe(digest); // the next revision, built from the same code, computes the same digest

    const f = await fixture({ revisionDigest: digest });
    // Delayed work is accepted by the revision that is active and waits, queued, for its time.
    const delayed = await f.client.run({ entry: "barrier", input: "later", afterSeconds: 3600 }, { background: true });
    expect(delayed.status).toBe("queued");
    expect(await work(f.db, delayed.id)).toMatchObject({ runtime_identity: JSON.stringify(f.oldRuntime), revision_digest: digest, state: "queued" });
    const next = await processFixture(f.root, f.bearer);
    const c = await f.candidate(next);
    const receipt = await control(c.prepared, f.controlCredential, "activate", c.request);
    expect(receipt).toMatchObject({ phase: "active", runtime: c.candidateRuntime, committedAdmissionGeneration: 2 });
    expect(await admission(f.db)).toEqual({ generation: 2, identity: JSON.stringify(c.candidateRuntime) });
    // The old revision goes away without draining; its lease ends, and the candidate (same code) takes over what it accepted.
    process.kill(-f.old.pid, "SIGKILL");
    await bounded(f.old.exited, "old exit", 10_000);
    const adopted = await until("the candidate adopted the old revision's queued run", async () => {
      const current = await work(f.db, delayed.id);
      return current?.runtime_identity === JSON.stringify(c.candidateRuntime) ? current : undefined;
    }, 150_000); // the old lease ends within 40 s, then the candidate's 30 s sweep adopts
    expect(adopted).toMatchObject({ revision_digest: digest, state: "queued" });
    expect(await row(f.db, delayed.id)).toMatchObject({ id: delayed.id, status: "queued" });
    expect((await lease(f.db, c.candidateRuntime))?.phase).toBe("active");
    expect(await health(c.prepared.url)).toBe(200);
  }, 240_000);
});
