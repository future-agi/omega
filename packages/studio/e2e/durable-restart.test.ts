// Studio durable runs, end to end: the BUILT `omega dev` CLI as real OS processes (killed with SIGKILL and
// restarted), its real SQLite dev store, and the `guarded` fixture entry. The only fake is the model, a
// function model (deterministic) from @omega/core/testing. Nothing reaches a non-loopback host.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AgentWorkflowRunner, agentWorkflowStreamEventToJson, FileWorkflowRunStore, type AgentWorkflow, type JsonObject } from "@omega/core";
import { linkStudioModules, WORKER_STARTUP_ENV } from "./project-node-modules.js";
import { devKeyIn } from "./dev-key-file.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const cli = path.join(repo, "packages", "cli", "dist", "index.js");
const guarded = path.join(repo, "packages", "studio", "fixtures", "studio-fixture", "entries", "guarded.ts");
/** The workspace's own copy of the guarded entry: inside omega dev's project root (its directory), as G1 admits entries. */
const guardedIn = (dir: string) => path.join(dir, "entries", "guarded.ts");
const MARKER = "[internal-ref:7f3a]";
const ORDER_ID = "A-1001";
const INPUT = `Where is order ${ORDER_ID}?`;

interface Dev {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly url: string;
  readonly stdout: () => string;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}
interface Reply { readonly status: number; readonly body: any }
interface Replay { readonly text: string; readonly ids: number[]; readonly events: JsonObject[]; readonly kinds: string[] }

const children = new Set<ChildProcess>();
const dirs: string[] = [];
/** Each omega dev start's token (from the link it printed), by its URL: every API request sends it. */
const tokens = new Map<string, string>();
const authorized = (url: string): Record<string, string> => ({ authorization: `Bearer ${tokens.get(url) ?? ""}` });

// The spawned CLI gets a temp HOME/XDG, no update check, and no tracing or provider credentials.
function childEnv(dir: string): NodeJS.ProcessEnv {
  const dropped = /^(OTEL_|OMEGA_TRACE|FI_)|_API_KEY$|_TOKEN$|^GOOGLE_|^VERTEX|^ANTHROPIC|^OPENAI|^GEMINI/;
  // The runner's own NODE_OPTIONS (a vitest heap size) is no worker startup G1 admits (project-node-modules.ts).
  const kept = Object.entries(process.env).filter(([name]) => !dropped.test(name) && !WORKER_STARTUP_ENV.test(name));
  return {
    ...Object.fromEntries(kept),
    HOME: path.join(dir, "home"),
    XDG_CONFIG_HOME: path.join(dir, "xdg-config"),
    XDG_DATA_HOME: path.join(dir, "xdg-data"),
    XDG_CACHE_HOME: path.join(dir, "xdg-cache"),
    XDG_STATE_HOME: path.join(dir, "xdg-state"),
    GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig"),
    OMEGA_NO_UPDATE_CHECK: "1"
  };
}

/** A workspace with its own copy of the guarded entry and the node_modules layout G1 admits (project-node-modules.ts). */
async function workspace(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `omega-studio-w1b-${name}-`));
  dirs.push(dir);
  mkdirSync(path.join(dir, "entries"));
  copyFileSync(guarded, guardedIn(dir));
  linkStudioModules(dir);
  return dir;
}

/** Starts `omega dev` on the guarded entry in `dir` (default store and legacy paths) and waits for its URL. */
function startDev(dir: string): Promise<Dev> {
  const args = [cli, "dev", "--workflow", guardedIn(dir), "--port", "0"];
  const child = spawn(process.execPath, args, { cwd: dir, env: childEnv(dir), stdio: ["ignore", "pipe", "pipe"] });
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
      // The store line follows the URL line; wait for both so stdout assertions see recovery output.
      if (url !== undefined && out.includes("Runs are kept in")) {
        tokens.set(url, devKeyIn(dir));
        resolve({ child, pid: child.pid!, url, stdout: () => out, exited });
      }
    });
    child.stderr!.on("data", (chunk) => { err += String(chunk); });
    void exited.then((exit) => reject(new Error(`omega dev exited ${exit.code ?? exit.signal} before listening: ${err}`)));
  });
}

async function call(url: string, route: string, init?: { body: unknown; async?: boolean }): Promise<Reply> {
  const response = await fetch(url + route, init === undefined ? { headers: authorized(url) } : {
    method: "POST",
    headers: { ...authorized(url), "content-type": "application/json", ...(init.async === false ? {} : { prefer: "respond-async" }) },
    body: JSON.stringify(init.body)
  });
  return { status: response.status, body: await response.json() };
}

async function getRun(url: string, runId: string): Promise<any> {
  const reply = await call(url, `/studio/v1/runs/${encodeURIComponent(runId)}`);
  expect(reply.status).toBe(200);
  return reply.body;
}

async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function replay(url: string, runId: string): Promise<Replay> {
  const text = await fetch(`${url}/studio/v1/runs/${encodeURIComponent(runId)}/stream`, { headers: authorized(url) }).then((response) => response.text());
  const frames = text.split("\n\n").filter((frame) => frame.startsWith("id: "));
  const events = frames.map((frame) => JSON.parse(frame.slice(frame.indexOf("data: ") + 6)) as JsonObject);
  return { text, ids: frames.map((frame) => Number(frame.slice(4, frame.indexOf("\n")))), events, kinds: events.map((event) => String(event.kind)) };
}

/** Studio's own run-index row, read straight from the SQLite file another process is writing. */
function indexRow(store: string, runId: string): Record<string, unknown> | undefined {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (file: string, options: object) => any };
  const db = new DatabaseSync(store, { readOnly: true });
  try { return db.prepare("SELECT status, last_checkpoint_id, owner_pid FROM studio_runs WHERE id = ?").get(runId); } finally { db.close(); }
}

const step = (run: any, nodeId: string) => run.steps.find((item: any) => item.nodeId === nodeId);

function expectGuardedAnswer(run: any): void {
  const answer = step(run, "answer");
  expect(answer.output.guardrails[0]).toMatchObject({ guardrailId: "strip-marker", action: "redacted" });
  expect(answer.output.content).toBe(`Order ${ORDER_ID} ships tomorrow.`);
  expect(JSON.stringify(run)).not.toContain(MARKER);
}

/** The pid of the worker process that runs this omega dev's code (tools run there, never in omega dev itself). */
async function workerPid(url: string): Promise<number> {
  const worker = (await call(url, "/studio/v1/info")).body.worker;
  expect(worker).toMatchObject({ state: "ready" });
  return worker.pid as number;
}

function expectLookupServedBy(run: any, pid: number): void {
  expect(step(run, "lookup").output).toMatchObject({ name: "lookup_order", ok: true, content: { orderId: ORDER_ID, status: "shipped", servedByPid: pid } });
}

const contiguous = (ids: number[]) => ids.map((_, index) => index + 1);
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

beforeAll(() => {
  if (!existsSync(cli)) throw new Error(`The durable-restart e2e drives the built CLI; build it first (pnpm --filter @omega/cli build): ${cli} is missing`);
});
afterEach(() => { for (const child of children) child.kill("SIGKILL"); });
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("omega dev durable runs (built CLI, function model (deterministic))", () => {
  it("function model (deterministic): a run SIGKILLed mid-flight is interrupted at its exact last checkpoint; one of two Continues finishes it", async () => {
    const dir = await workspace("crash");
    const store = path.join(dir, ".omega", "studio", "studio.sqlite");
    const dev1 = await startDev(dir);
    const accepted = await call(dev1.url, "/studio/v1/runs", { body: { input: INPUT } });
    expect(accepted.status).toBe(202);
    const runId = accepted.body.id as string;
    const running = await poll(() => getRun(dev1.url, runId), (run) => run.checkpoints.length >= 2, "two checkpoints");
    expect(running.status).toBe("running");
    expect(running.checkpoints).toHaveLength(2);
    expect(running.checkpoints[1]).toMatchObject({ phase: "after_superstep", nextNodeIds: ["lookup"] });
    const lastCheckpointId = running.checkpoints[1].id as string;
    // Persisted, not only in memory: the dev store's own row already names that checkpoint.
    expect(indexRow(store, runId)).toMatchObject({ status: "running", last_checkpoint_id: lastCheckpointId, owner_pid: dev1.pid });

    dev1.child.kill("SIGKILL");
    expect((await dev1.exited).signal).toBe("SIGKILL");
    const dev2 = await startDev(dir);
    expect(dev2.stdout()).toContain("1 run was cut off");
    const interrupted = await getRun(dev2.url, runId);
    expect(interrupted).toMatchObject({ id: runId, status: "interrupted", lastCheckpointId, endedAt: null, output: null });
    expect(interrupted.checkpoints.map((checkpoint: any) => checkpoint.id)).toEqual(running.checkpoints.map((checkpoint: any) => checkpoint.id));
    expect(typeof interrupted.interruptedAt).toBe("string");
    expect((await call(dev2.url, "/studio/v1/runs")).body.runs).toContainEqual(expect.objectContaining({ id: runId, status: "interrupted", lastCheckpointId }));
    const cut = await replay(dev2.url, runId);
    expect(cut.ids).toEqual(contiguous(cut.ids));
    expect(cut.kinds.filter((kind) => kind === "workflow.checkpointed")).toHaveLength(2);
    expect(cut.text).toMatch(/event: studio\.end\ndata: \{"kind":"studio\.end","runId":"[^"]+","status":"interrupted"\}\n\n$/);

    const route = `/studio/v1/runs/${encodeURIComponent(runId)}/continue`;
    const request = { body: { checkpointId: lastCheckpointId } };
    const both = await Promise.all([call(dev2.url, route, request), call(dev2.url, route, request)]);
    expect(both.map((reply) => reply.status).sort()).toEqual([202, 409]);
    const winner = both.find((reply) => reply.status === 202)!.body;
    expect(both.find((reply) => reply.status === 409)!.body.error.code).toBe("invalid_run");
    expect(winner).toMatchObject({ id: runId, status: "running" });

    const done = await poll(() => getRun(dev2.url, runId), (run) => run.status !== "running", "the continued run");
    expect(done).toMatchObject({ id: runId, status: "succeeded", metadata: { resumedFromCheckpointId: lastCheckpointId } });
    expectGuardedAnswer(done);
    expectLookupServedBy(done, await workerPid(dev2.url));
    expect(done.steps.map((item: any) => item.nodeId)).toEqual(["input", "answer", "lookup", "final"]);
    // Exactly one continuation executed (the accepted one), as its own runner attempt.
    const continuations = done.metadata.workflowRunLineage.continuations.map((item: any) => item.runId as string);
    expect(continuations).toHaveLength(1);
    const executionId = continuations[0]!;
    expect(executionId).not.toBe(runId);

    // The stored stream survives another restart: contiguous ids from 1, the cut-off attempt's events first.
    const finished = await replay(dev2.url, runId);
    dev2.child.kill("SIGTERM");
    await dev2.exited;
    const dev3 = await startDev(dir);
    const restarted = await replay(dev3.url, runId);
    expect(restarted.text).toBe(finished.text);
    expect(restarted.ids).toEqual(contiguous(restarted.ids));
    expect(restarted.events.slice(0, cut.events.length)).toEqual(cut.events);
    expect(new Set(restarted.events.map((event) => event.workflowRunId))).toEqual(new Set([runId, executionId]));
    expect(restarted.kinds.at(-1)).toBe("workflow.finished");
  }, 120_000);

  it.each([["before", "input"], ["before", "final"], ["after", "final"]] as const)("function model (deterministic): %s %s pauses the run; after a restart Continue finishes it under the same id", async (when, nodeId) => {
    const dir = await workspace("pause");
    const dev1 = await startDev(dir);
    const refused = await call(dev1.url, "/studio/v1/runs", { body: { input: INPUT, breakpoints: { after: ["missing"] } }, async: false });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({ code: "invalid_breakpoint", details: { reason: "breakpoint_unknown_node", nodeId: "missing" } });
    expect((await call(dev1.url, "/studio/v1/runs")).body.runs).toEqual([]);
    const paused = await call(dev1.url, "/studio/v1/runs", { body: { input: INPUT, breakpoints: { [when]: [nodeId] } }, async: false });
    expect(paused.status).toBe(200);
    const runId = paused.body.id as string;
    expect(paused.body).toMatchObject({ status: "paused", pause: { kind: "breakpoint", [when]: [nodeId], nextNodeIds: when === "before" ? [nodeId] : [] } });
    if (when === "after") {
      expect(step(paused.body, "final")).toMatchObject({ status: "succeeded" });
      expect(paused.body.checkpoints.at(-1)).toMatchObject({ phase: "after_superstep", nextNodeIds: [] });
    }
    if (nodeId === "input") {
      expect(paused.body.steps).toEqual([]);
      expect(paused.body.supersteps).toBe(0);
      expect(paused.body.checkpoints).toEqual([expect.objectContaining({ phase: "after_superstep", superstep: -1, nextNodeIds: ["input"] })]);
    }
    expect(paused.body.pause.checkpointId).toBe(paused.body.lastCheckpointId);
    expect(paused.body.approvals).toBeUndefined();
    // A final-node pause has already called lookup; an initial pause has executed nothing.
    const servedBy = nodeId === "final" ? await workerPid(dev1.url) : undefined;

    dev1.child.kill("SIGKILL");
    await dev1.exited;
    const dev2 = await startDev(dir);
    expect(dev2.stdout()).not.toContain("cut off");
    expect(await getRun(dev2.url, runId)).toMatchObject({ id: runId, status: "paused", lastCheckpointId: paused.body.lastCheckpointId });
    const accepted = await call(dev2.url, `/studio/v1/runs/${encodeURIComponent(runId)}/continue`, { body: {} });
    expect(accepted.status).toBe(202);
    const done = await poll(() => getRun(dev2.url, runId), (run) => run.status !== "running", "the continued run");
    expect(done).toMatchObject({ id: runId, status: "succeeded" });
    expect(done.steps.map((item: any) => item.nodeId)).toEqual(["input", "answer", "lookup", "final"]);
    expectGuardedAnswer(done);
    expectLookupServedBy(done, servedBy ?? await workerPid(dev2.url));
    expect(done.checkpoints[0]).toEqual(paused.body.checkpoints[0]);
    if (when === "after") {
      expect(done.output).toEqual(step(paused.body, "final").output);
      const finished = await replay(dev2.url, runId);
      expect(finished.events.filter((event) => event.kind === "workflow.step.started" && event.nodeId === "final")).toHaveLength(1);
    }
    expect((await call(dev2.url, "/studio/v1/runs")).body.runs).toEqual([expect.objectContaining({ id: runId, status: "succeeded" })]);
  }, 120_000);

  it("lists runs from the legacy .omega/studio-runs.json and never writes it (no model: input and output nodes)", async () => {
    const dir = await workspace("legacy");
    const legacyFile = path.join(dir, ".omega", "studio-runs.json");
    const workflow: AgentWorkflow = {
      id: "legacy-echo", name: "Legacy echo", outputNodeId: "out",
      nodes: [{ id: "input", kind: "input" }, { id: "out", kind: "output", config: { inputFrom: "input" } }],
      edges: [{ id: "input-out", source: "input", target: "out" }]
    };
    const events: JsonObject[] = [];
    const runner = new AgentWorkflowRunner({ onEvent: (event) => { events.push(agentWorkflowStreamEventToJson(event)); } });
    const run = await runner.run(workflow, { input: "from an older omega dev" });
    await new FileWorkflowRunStore(legacyFile).save({ workflow, input: { input: "from an older omega dev" }, run, streamEvents: events });
    const before = { hash: sha256(legacyFile), mtime: statSync(legacyFile).mtimeMs, entries: readdirSync(path.dirname(legacyFile)).sort() };

    const dev = await startDev(dir);
    const listed = (await call(dev.url, "/studio/v1/runs")).body.runs;
    expect(listed).toContainEqual(expect.objectContaining({ id: run.id, workflowId: "legacy-echo", status: "succeeded", threadId: null }));
    expect(await getRun(dev.url, run.id)).toMatchObject({ id: run.id, status: "succeeded", origin: "legacy", output: "from an older omega dev" });
    const stored = await replay(dev.url, run.id);
    expect(stored.ids).toEqual(events.map((_, index) => index + 1));
    dev.child.kill("SIGTERM");
    await dev.exited;
    expect(sha256(legacyFile)).toBe(before.hash);
    expect(statSync(legacyFile).mtimeMs).toBe(before.mtime);
    // The new default dev store sits beside the untouched legacy file, with the project's key (OD-1 b) and the
    // .gitignore that keeps it out of git; nothing else.
    expect(readdirSync(path.dirname(legacyFile)).sort()).toEqual([...before.entries, ".gitignore", "studio", "studio.key"].sort());
    expect(existsSync(path.join(dir, ".omega", "studio", "studio.sqlite"))).toBe(true);
  }, 60_000);
});
