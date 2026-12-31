// W2b acceptance, end to end: the BUILT `omega dev` CLI as real OS processes (restarted, and killed with
// SIGKILL), its real SQLite dev store, on a copy of the Studio fixture project. Runs use the `router` and
// `slow-steps` entries, whose models are function models (deterministic) from @omega/core/testing: scripted
// replies after a fixed delay. Nothing else is faked. Every API request carries the token the start printed.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { StudioClient, type StudioSseFrame } from "@omega/studio-protocol";
import { linkStudioModules, WORKER_STARTUP_ENV } from "./project-node-modules.js";
import { devKeyIn } from "./dev-key-file.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const cli = path.join(repo, "packages", "cli", "dist", "index.js");
const studioDist = path.join(repo, "packages", "studio", "dist", "index.js");
const fixture = path.join(repo, "packages", "studio", "fixtures", "studio-fixture");
const ROUTER_INPUT = { question: "Which lane?" };

interface Dev {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly url: string;
  readonly token: string;
  readonly client: StudioClient;
  readonly stdout: () => string;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}
interface Reply { readonly status: number; readonly body: any; readonly headers: Headers }

const children = new Set<ChildProcess>();
const dirs: string[] = [];

function childEnv(dir: string): NodeJS.ProcessEnv {
  const dropped = /^(OTEL_|OMEGA_TRACE|FI_)|_API_KEY$|_TOKEN$|^GOOGLE_|^VERTEX|^ANTHROPIC|^OPENAI|^GEMINI/;
  // The runner's own NODE_OPTIONS (a vitest heap size) is no worker startup G1 admits (project-node-modules.ts).
  const kept = Object.entries(process.env).filter(([name]) => !dropped.test(name) && !WORKER_STARTUP_ENV.test(name));
  return {
    ...Object.fromEntries(kept),
    HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "xdg-config"), XDG_DATA_HOME: path.join(dir, "xdg-data"),
    XDG_CACHE_HOME: path.join(dir, "xdg-cache"), XDG_STATE_HOME: path.join(dir, "xdg-state"), GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig"),
    OMEGA_NO_UPDATE_CHECK: "1", OMEGA_FI_TRACING: "off"
  };
}

/**
 * A fresh copy of the fixture project that resolves @omega/core (and each package the fixture in the repo resolves)
 * through the layout G1 admits: a real node_modules directory, @omega/core one link to the checkout core.
 */
async function project(name: string): Promise<string> {
  const dir = realpathSync(await mkdtemp(path.join(tmpdir(), `omega-studio-w2b-${name}-`)));
  dirs.push(dir);
  const copy = path.join(dir, "project");
  cpSync(fixture, copy, { recursive: true });
  linkStudioModules(copy);
  return copy;
}

function startDev(dir: string, extra: readonly string[] = []): Promise<Dev> {
  const child = spawn(process.execPath, [cli, "dev", "--port", "0", ...extra], {
    cwd: dir, env: childEnv(path.dirname(dir)), stdio: ["ignore", "pipe", "pipe"]
  });
  children.add(child);
  let out = "";
  let err = "";
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => { children.delete(child); resolve({ code, signal }); });
  });
  return new Promise((resolve, reject) => {
    child.stdout!.on("data", (chunk) => {
      out += String(chunk);
      const url = out.match(/^Open (http:\/\/127\.0\.0\.1:\d+)\/(?:#t=|$)/m)?.[1];
      if (url !== undefined && out.includes("Runs are kept in")) {
        const token = devKeyIn(dir);
        resolve({ child, pid: child.pid!, url, token, client: new StudioClient({ baseUrl: url, token }), stdout: () => out + err, exited });
      }
    });
    child.stderr!.on("data", (chunk) => { err += String(chunk); });
    void exited.then((exit) => reject(new Error(`omega dev exited ${exit.code ?? exit.signal} before listening: ${err}`)));
  });
}

async function stop(dev: Dev, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  dev.child.kill(signal);
  await dev.exited;
}

async function api(dev: Dev, method: string, route: string, init: { body?: unknown; headers?: Record<string, string>; token?: boolean } = {}): Promise<Reply> {
  const response = await fetch(dev.url + route, {
    method,
    headers: {
      ...(init.token === false ? {} : { authorization: `Bearer ${dev.token}` }),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) })
  });
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : JSON.parse(text), headers: response.headers };
}

/** A raw request, so the Host and Origin headers are exactly what the test says. */
function raw(dev: Dev, route: string, method: string, headers: Record<string, string>): Promise<{ status: number; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: new URL(dev.url).port, path: route, method, headers }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Reads a run's stream from `lastEventId` until it ends, or until `stopAt` says to drop the connection: the
 * client then stops reading at that frame (frames already in the same chunk are never seen) and disconnects.
 */
async function readRun(dev: Dev, runId: string, lastEventId: string, stopAt?: (frame: StudioSseFrame) => boolean): Promise<StudioSseFrame[]> {
  const frames: StudioSseFrame[] = [];
  const controller = new AbortController();
  const stream = dev.client.streamRun(runId, { lastEventId, signal: controller.signal, onFrame: (frame) => {
    if (controller.signal.aborted) return;
    frames.push(frame);
    if (stopAt?.(frame) === true) controller.abort();
  } });
  await stream.done;
  return frames;
}

const seqs = (frames: readonly StudioSseFrame[]) => frames.filter((frame) => frame.id !== undefined).map((frame) => Number(frame.id));
const endOf = (frames: readonly StudioSseFrame[]) => JSON.parse(frames.find((frame) => frame.event === "studio.end")?.data ?? "null");
const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, index) => from + index);

function sqlite(file: string): { all(sql: string, ...params: unknown[]): any[]; close(): void } {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (file: string, options: object) => any };
  const db = new DatabaseSync(file, { readOnly: true });
  return { all: (sql, ...params) => db.prepare(sql).all(...params), close: () => db.close() };
}
const storeOf = (dir: string) => path.join(dir, ".omega", "studio", "studio.sqlite");

async function poll<T>(read: () => Promise<T> | T, done: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

beforeAll(() => {
  for (const file of [cli, studioDist]) if (!existsSync(file)) throw new Error(`This e2e drives built code; build it first: ${file} is missing`);
});
afterEach(() => { for (const child of children) child.kill("SIGKILL"); });
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("omega dev threads, runs, auth and resumable streams (built CLI, function model (deterministic))", () => {
  it("info returns 401 without the token and 200 with it; the opt-in token file is the owner's only and goes away on exit", async () => {
    const dir = await project("auth");
    const tokenFile = path.join(path.dirname(dir), "studio.token");
    const dev = await startDev(dir, ["--token-file", tokenFile]);
    expect((await api(dev, "GET", "/studio/v1/info", { token: false })).status).toBe(401);
    expect((await api(dev, "GET", "/studio/v1/info", { headers: { authorization: `Bearer ${"x".repeat(43)}` }, token: false })).status).toBe(401);
    expect((await api(dev, "GET", `/studio/v1/info?t=${dev.token}`, { token: false })).status).toBe(401);
    const info = await api(dev, "GET", "/studio/v1/info");
    expect(info.status).toBe(200);
    expect(info.body.capabilities).toEqual(expect.arrayContaining(["threads", "cancel", "stream-resume", "idempotency", "token-auth"]));
    expect(readFileSync(tokenFile, "utf8").trim()).toBe(dev.token);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    // The token is in no file the dev store keeps.
    for (const item of readdirSync(path.dirname(storeOf(dir)), { recursive: true, withFileTypes: true })) {
      if (item.isFile()) expect(readFileSync(path.join(item.parentPath, item.name)).includes(dev.token), item.name).toBe(false);
    }
    // A plain restart keeps the project's key (OD-1 b); --new-key replaces it, and the old one is refused.
    const kept = await (async () => { await stop(dev); return startDev(dir); })();
    expect(existsSync(tokenFile)).toBe(false);
    expect(kept.token).toBe(dev.token);
    expect((await api(kept, "GET", "/studio/v1/info")).status).toBe(200); // the key file's key opens the restarted server
    const next = await (async () => { await stop(kept); return startDev(dir, ["--new-key"]); })();
    expect(next.token).not.toBe(dev.token);
    expect((await api(next, "GET", "/studio/v1/info")).status).toBe(200);
    expect((await api(next, "GET", "/studio/v1/info", { headers: { authorization: `Bearer ${dev.token}` }, token: false })).status).toBe(401);
    await stop(next);
  }, 60_000);

  it("Origin evil.example and Host evil.example each get 403; an allowlisted preflight gets 204 with the PNA header; each new origin prints once", async () => {
    const dir = await project("origin");
    const dev = await startDev(dir, ["--allow-origin", "https://tools.example"]);
    const auth = { authorization: `Bearer ${dev.token}` };
    expect((await raw(dev, "/studio/v1/info", "GET", { ...auth, origin: "https://evil.example" })).status).toBe(403);
    expect((await raw(dev, "/studio/v1/info", "GET", { ...auth, host: "evil.example" })).status).toBe(403);
    const preflight = await raw(dev, "/studio/v1/runs", "OPTIONS", {
      origin: "https://tools.example", "access-control-request-method": "POST", "access-control-request-private-network": "true"
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers).toMatchObject({ "access-control-allow-origin": "https://tools.example", "access-control-allow-private-network": "true" });
    expect((await raw(dev, "/studio/v1/runs", "OPTIONS", { origin: "https://evil.example", "access-control-request-method": "POST" })).status).toBe(403);
    expect(dev.stdout()).toContain("Also answering browser pages on https://tools.example");
    expect(dev.stdout()).not.toContain("first authenticated request");
    for (let index = 0; index < 2; index += 1) {
      expect((await raw(dev, "/studio/v1/info", "GET", { ...auth, origin: "https://tools.example" })).status).toBe(200);
    }
    await poll(() => dev.stdout(), (out) => out.includes("Studio: first authenticated request from https://tools.example"), "the origin line");
    expect(dev.stdout().match(/first authenticated request from https:\/\/tools\.example/g)).toHaveLength(1);
    await stop(dev);
  }, 60_000);

  it("function model (deterministic): two threads keep only their own runs; a thread survives a restart; a stateless run creates no thread row", async () => {
    const dir = await project("threads");
    const dev = await startDev(dir);
    const one = await dev.client.createThread({ entryId: "router", name: "one" });
    const two = await dev.client.createThread({ entryId: "router", name: "two" });
    const runOne = await dev.client.runOnThread(one.id, { input: ROUTER_INPUT });
    const runTwo = await dev.client.runOnThread(two.id, { input: ROUTER_INPUT });
    expect([runOne.status, runOne.threadId, runTwo.threadId]).toEqual(["succeeded", one.id, two.id]);
    const threadRows = () => { const db = sqlite(storeOf(dir)); try { return db.all("SELECT id FROM studio_threads").length; } finally { db.close(); } };
    expect(threadRows()).toBe(2);
    const stateless = await dev.client.run({ entry: "router", input: ROUTER_INPUT });
    expect(stateless).toMatchObject({ status: "succeeded", threadId: null, entryId: "router" });
    expect(stateless.output).toBeTruthy();
    expect(threadRows()).toBe(2);
    expect((await dev.client.listThreads()).total).toBe(2);
    await stop(dev, "SIGKILL");
    const after = await startDev(dir);
    expect((await after.client.listThreads({ sort: "name" })).threads.map((thread) => [thread.id, thread.runCount, thread.status]))
      .toEqual([[one.id, 1, "idle"], [two.id, 1, "idle"]]);
    expect((await after.client.threadRuns(one.id)).runs.map((run) => run.id)).toEqual([runOne.id]);
    expect((await after.client.threadRuns(two.id)).runs.map((run) => run.id)).toEqual([runTwo.id]);
    expect((await after.client.threadState(one.id)).state?.runId).toBe(runOne.id);
    await stop(after);
  }, 90_000);

  it("function model (deterministic): cancel during slow-steps step 2 gives cancelled; step 1 stays checkpointed; no final step", async () => {
    const dir = await project("cancel");
    const dev = await startDev(dir);
    const thread = await dev.client.createThread({ entryId: "slow-steps" });
    const started = await dev.client.runOnThread(thread.id, { input: "go" }, { background: true });
    let cancelled: Awaited<ReturnType<StudioClient["cancel"]>> | undefined;
    const frames = await readRun(dev, started.id, "0", (frame) => {
      if (frame.event === "workflow.step.started" && JSON.parse(frame.data).nodeId === "step2" && cancelled === undefined) {
        void dev.client.cancel(started.id).then((run) => { cancelled = run; });
      }
      return false;
    });
    expect(endOf(frames)).toEqual({ kind: "studio.end", runId: started.id, status: "cancelled" });
    await poll(() => cancelled, (run) => run !== undefined, "the cancel reply");
    expect(cancelled!.status).toBe("cancelled");
    const run = await dev.client.getRun(started.id);
    expect(run.status).toBe("cancelled");
    expect(run.steps.map((step) => step.nodeId)).not.toContain("final");
    expect(run.steps.filter((step) => step.status === "succeeded").map((step) => step.nodeId)).toEqual(["input", "step1"]);
    const history = await dev.client.checkpoints(started.id);
    expect(history.items.some((item) => item.checkpoint.phase === "after_superstep" && item.checkpoint.completedNodeIds.includes("step1"))).toBe(true);
    expect(history.items.every((item) => !item.checkpoint.completedNodeIds.includes("final"))).toBe(true);
    expect((await dev.client.getThread(thread.id)).status).toBe("idle");
    await stop(dev);
  }, 60_000);

  it("fake-detector: after an omega dev restart, Last-Event-ID: 5 on a finished run delivers exactly 6..end with no gap or duplicate", async () => {
    const dir = await project("resume");
    const dev = await startDev(dir);
    const started = await dev.client.run({ entry: "slow-steps", input: "go" }, { background: true });
    const dropped = await readRun(dev, started.id, "0", (frame) => frame.id === "5");
    expect(seqs(dropped)).toEqual([1, 2, 3, 4, 5]);
    expect((await dev.client.join(started.id)).status).toBe("succeeded");
    const before = await readRun(dev, started.id, "0");
    await stop(dev, "SIGKILL");
    const after = await startDev(dir);
    const resumed = await readRun(after, started.id, "5");
    const end = seqs(await readRun(after, started.id, "0")).length;
    expect(end).toBeGreaterThan(5);
    expect(seqs(resumed)).toEqual(range(6, end));
    expect(new Set(seqs(resumed)).size).toBe(seqs(resumed).length);
    expect(endOf(resumed)).toEqual({ kind: "studio.end", runId: started.id, status: "succeeded" });
    // The same stored events as before the restart, read from the persisted per-run log.
    expect(resumed.filter((frame) => frame.id !== undefined).map((frame) => frame.data)).toEqual(
      before.filter((frame) => frame.id !== undefined && Number(frame.id) > 5).map((frame) => frame.data));
    const db = sqlite(storeOf(dir));
    try { expect(db.all("SELECT seq FROM studio_run_events WHERE run_id = ? ORDER BY seq", started.id).map((row) => row.seq)).toEqual(range(1, end)); }
    finally { db.close(); }
    await stop(after);
  }, 90_000);

  it("function model (deterministic): a run cut mid-flight streams up to its last persisted seq, and after Continue the seqs carry on", async () => {
    const dir = await project("cut");
    const dev = await startDev(dir);
    const started = await dev.client.run({ entry: "slow-steps", input: "go" }, { background: true });
    const seen = await readRun(dev, started.id, "0", (frame) => frame.event === "workflow.step.started" && JSON.parse(frame.data).nodeId === "step2");
    await stop(dev, "SIGKILL");
    const after = await startDev(dir);
    await poll(() => after.stdout(), (out) => out.includes("1 run was cut off"), "the recovery line");
    const cut = await readRun(after, started.id, "3");
    const last = Math.max(...seqs(seen), ...seqs(cut));
    expect(seqs(cut)).toEqual(range(4, last));
    expect(endOf(cut)).toEqual({ kind: "studio.end", runId: started.id, status: "interrupted" });
    const run = await after.client.getRun(started.id);
    expect(run.status).toBe("interrupted");
    const continued = await api(after, "POST", `/studio/v1/runs/${encodeURIComponent(started.id)}/continue`, { body: { checkpointId: run.lastCheckpointId } });
    expect(continued.status).toBe(200);
    const rest = await readRun(after, started.id, String(last));
    expect(seqs(rest)[0]).toBe(last + 1);
    expect(seqs(rest)).toEqual(range(last + 1, last + seqs(rest).length));
    expect(endOf(rest)).toEqual({ kind: "studio.end", runId: started.id, status: "succeeded" });
    expect(seqs(await readRun(after, started.id, "0"))).toEqual(range(1, last + seqs(rest).length));
    await stop(after);
  }, 90_000);

  it("function model (deterministic): a thread stream carries run-qualified events from two runs", async () => {
    const dir = await project("thread-stream");
    const dev = await startDev(dir);
    const thread = await dev.client.createThread({ entryId: "router" });
    const first = await dev.client.runOnThread(thread.id, { input: ROUTER_INPUT });
    const frames: StudioSseFrame[] = [];
    const controller = new AbortController();
    const stream = dev.client.streamThread(thread.id, { signal: controller.signal, onFrame: (frame) => frames.push(frame) });
    await poll(() => frames, (list) => list.some((frame) => frame.event === "studio.replayed"), "the stored part of the thread");
    const second = await dev.client.runOnThread(thread.id, { input: ROUTER_INPUT }, { background: true });
    await poll(() => frames, (list) => list.some((frame) => frame.event === "studio.end" && JSON.parse(frame.data).runId === second.id), "the live run's end");
    controller.abort();
    await stream.done;
    const events = frames.filter((frame) => frame.id !== undefined);
    const byRun = (runId: string) => events.filter((frame) => frame.id!.startsWith(`${runId}:`)).map((frame) => Number(frame.id!.split(":").at(-1)));
    expect(byRun(first.id)).toEqual(range(1, byRun(first.id).length));
    expect(byRun(second.id)).toEqual(range(1, byRun(second.id).length));
    expect(byRun(first.id).length + byRun(second.id).length).toBe(events.length);
    for (const frame of events) expect(JSON.parse(frame.data)).toMatchObject({ runId: frame.id!.split(":")[0], seq: Number(frame.id!.split(":").at(-1)) });
    await stop(dev);
  }, 60_000);

  it("function model (deterministic): the same Idempotency-Key returns the same run id with no second run, after a restart too", async () => {
    const dir = await project("idempotency");
    const dev = await startDev(dir);
    const send = (target: Dev, input: unknown) =>
      api(target, "POST", "/studio/v1/runs", { body: { entry: "router", input }, headers: { "idempotency-key": "w2b-key-1" } });
    const first = await send(dev, ROUTER_INPUT);
    const again = await send(dev, ROUTER_INPUT);
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.body.id).toBe(first.body.id);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect((await send(dev, { question: "another" })).status).toBe(422);
    await stop(dev);
    const after = await startDev(dir);
    expect((await send(after, ROUTER_INPUT)).body.id).toBe(first.body.id);
    expect((await after.client.listRuns()).runs.map((run) => run.id)).toEqual([first.body.id]);
    const db = sqlite(storeOf(dir));
    try { expect(db.all("SELECT id FROM studio_runs").map((row) => row.id)).toEqual([first.body.id]); } finally { db.close(); }
    await stop(after);
  }, 60_000);

  it("retention (injected clock) deletes an aged finished run and keeps an aged paused one; omega dev then lists only what was kept", async () => {
    const dir = await project("retention");
    const dev = await startDev(dir);
    const finished = await dev.client.run({ entry: "router", input: ROUTER_INPUT });
    const paused = await dev.client.run({ entry: "router", input: ROUTER_INPUT, breakpoints: { before: ["final"] } });
    expect([finished.status, paused.status]).toEqual(["succeeded", "paused"]);
    await stop(dev);
    const { StudioDevStore } = await import(studioDist) as typeof import("../src/index.js");
    const aged = await StudioDevStore.open({ location: storeOf(dir), clock: () => new Date(Date.now() + 31 * 24 * 60 * 60 * 1000) });
    try { expect(aged.applyRetention().deletedRunIds).toEqual([finished.id]); } finally { aged.close(); }
    const after = await startDev(dir);
    expect((await after.client.listRuns()).runs.map((run) => [run.id, run.status])).toEqual([[paused.id, "paused"]]);
    expect((await api(after, "GET", `/studio/v1/runs/${encodeURIComponent(finished.id)}`)).status).toBe(404);
    await stop(after);
  }, 60_000);
});
