// Fresh-process resume through public framework API. Real OS processes run the `guarded` workflow from
// workflow-resume-fresh-process.fixture.ts; the only fake is the model, which is scripted (deterministic).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { FileTraceSink } from "./file-trace-sink.js";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import type { JsonObject } from "./types.js";
import type { AgentWorkflowRunOutput, AgentWorkflowStepResult } from "./workflow.js";
import { workflowRunBreakpointPause } from "./workflow-breakpoints.js";
import { MARKER, ORDER_ID, type P1Args, type P1Line, type P2Args, type P2Report } from "./workflow-resume-fresh-process.fixture.js";
import { workflowRunLineageRunIds } from "./workflow-run-lineage.js";
import { summarizeWorkflowRunRecord, workflowApprovalQueue, type WorkflowRunRecord } from "./workflow-runs.js";

const fixturePath = fileURLToPath(new URL("./workflow-resume-fresh-process.fixture.ts", import.meta.url));
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Driver {
  readonly child: ChildProcess;
  readonly lines: P1Line[];
  readonly stderr: () => string;
  readonly started: Promise<P1Line>;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}

// A child gets a temp HOME/XDG and no tracing exporter settings; NODE_OPTIONS (the sign-in guard) is kept.
function childEnv(dir: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OTEL_|OMEGA_TRACE|FI_)/.test(name)));
  return {
    ...env,
    HOME: path.join(dir, "home"),
    XDG_CONFIG_HOME: path.join(dir, "xdg-config"),
    XDG_DATA_HOME: path.join(dir, "xdg-data"),
    XDG_CACHE_HOME: path.join(dir, "xdg-cache"),
    XDG_STATE_HOME: path.join(dir, "xdg-state"),
    GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig")
  };
}

function spawnDriver(args: P1Args | P2Args, dir: string): Driver {
  const child = spawn(process.execPath, ["--import", tsxLoader, fixturePath, JSON.stringify(args)], {
    cwd: dir,
    env: childEnv(dir),
    stdio: ["ignore", "pipe", "pipe"]
  });
  const lines: P1Line[] = [];
  let out = "";
  let err = "";
  let onStarted: (line: P1Line) => void = () => undefined;
  let onNeverStarted: (error: Error) => void = () => undefined;
  const started = new Promise<P1Line>((resolve, reject) => { onStarted = resolve; onNeverStarted = reject; });
  void started.catch(() => undefined);
  child.stdout!.on("data", (chunk) => {
    out += String(chunk);
    let index: number;
    while ((index = out.indexOf("\n")) >= 0) {
      const line = JSON.parse(out.slice(0, index)) as P1Line;
      out = out.slice(index + 1);
      lines.push(line);
      if (line.event === "started") onStarted(line);
    }
  });
  child.stderr!.on("data", (chunk) => { err += String(chunk); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => {
      // A no-op once started: only a driver that died before its run began rejects `started`.
      onNeverStarted(new Error(`driver exited ${code ?? signal} before its run started: ${err}`));
      resolve({ code, signal });
    });
  });
  return { child, lines, stderr: () => err, started, exited };
}

/** Runs P2 to completion and returns its report. */
async function runP2(args: P2Args, dir: string): Promise<P2Report> {
  const child = spawn(process.execPath, ["--import", tsxLoader, fixturePath, JSON.stringify(args)], {
    cwd: dir,
    env: childEnv(dir),
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  let err = "";
  child.stdout!.on("data", (chunk) => { out += String(chunk); });
  child.stderr!.on("data", (chunk) => { err += String(chunk); });
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  if (code !== 0) throw new Error(`P2 exited ${code}: ${err}`);
  return JSON.parse(out.trim().split("\n").at(-1)!) as P2Report;
}

/** Polls the store P1 writes until the run has `count` durable checkpoints. */
async function waitForCheckpoints(store: SqliteWorkflowRunStore, runId: string, count: number, driver: Driver): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const record = await store.get(runId);
    if (record !== undefined && record.run.checkpoints.length >= count) return;
    if (driver.child.exitCode !== null) throw new Error(`P1 exited before checkpoint ${count}: ${driver.stderr()}`);
    if (Date.now() > deadline) throw new Error(`checkpoint ${count} never became durable`);
    await sleep(20);
  }
}

function step(run: AgentWorkflowRunOutput, nodeId: string): AgentWorkflowStepResult & { readonly output: JsonObject } {
  const found = [...run.steps].reverse().find((item) => item.nodeId === nodeId && item.status === "succeeded");
  if (found === undefined) throw new Error(`no succeeded ${nodeId} step`);
  return found as AgentWorkflowStepResult & { readonly output: JsonObject };
}

let dir: string | undefined;
let store: SqliteWorkflowRunStore | undefined;
const drivers: Driver[] = [];

async function workspace(): Promise<{ readonly dir: string; readonly db: string; readonly traceFile: string }> {
  dir = await mkdtemp(path.join(tmpdir(), "omega-fresh-resume-"));
  await mkdir(path.join(dir, "home"), { recursive: true });
  return { dir, db: path.join(dir, "workflow-runs.sqlite"), traceFile: path.join(dir, "trace.json") };
}

afterEach(async () => {
  for (const driver of drivers.splice(0)) if (driver.child.exitCode === null) driver.child.kill("SIGKILL");
  store?.close();
  store = undefined;
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

/** Starts P1, waits for `count` durable checkpoints, SIGKILLs it, and returns the run as P1 left it. */
async function killP1AfterCheckpoint(count: number, paths: { dir: string; db: string; traceFile: string }) {
  const p1 = spawnDriver({ role: "p1", db: paths.db, traceFile: paths.traceFile }, paths.dir);
  drivers.push(p1);
  const { runId, pid } = await p1.started;
  store = await SqliteWorkflowRunStore.open(paths.db);
  await waitForCheckpoints(store, runId, count, p1);
  p1.child.kill("SIGKILL");
  const exit = await p1.exited;
  const stored = (await store.get(runId))!;
  return { runId, pid, exit, stored };
}

function expectGuardedAnswer(run: AgentWorkflowRunOutput): void {
  const answer = step(run, "answer");
  expect((answer.output.guardrails as JsonObject[])[0]).toMatchObject({ guardrailId: "strip-marker", action: "redacted" });
  expect(answer.output.content).toBe(`Order ${ORDER_ID} ships tomorrow.`);
  expect(JSON.stringify(answer.output)).not.toContain(MARKER);
}

function expectLookupServedBy(run: AgentWorkflowRunOutput, pid: number): void {
  const lookup = step(run, "lookup");
  expect(lookup.output).toMatchObject({ name: "lookup_order", ok: true });
  expect(lookup.output.content).toEqual({ orderId: ORDER_ID, status: "shipped", servedByPid: pid });
}

describe("fresh-process resume through app.resumeWorkflow, scripted (deterministic) model", () => {
  it("scripted (deterministic): after SIGKILL at checkpoint 2, fresh-process resumeWorkflow carries lookup_order and the redacted outcome; " +
    "a bare runner in that process fails on the tool", async () => {
    const paths = await workspace();
    const { runId, pid: p1Pid, exit, stored } = await killP1AfterCheckpoint(2, paths);
    expect(exit.signal).toBe("SIGKILL");
    // P1 died during the lookup: two durable checkpoints, the second scheduling `lookup`.
    expect(stored.run.checkpoints).toHaveLength(2);
    expect(stored.run.checkpoints[1]).toMatchObject({ phase: "after_superstep", nextNodeIds: ["lookup"] });
    expect(stored.run.steps.map((item) => item.nodeId)).toEqual(["input", "answer"]);

    const report = await runP2({ role: "p2", db: paths.db, runId, control: true }, paths.dir);
    expect(report.pid).not.toBe(p1Pid);
    expect(report.checkpoint).toEqual({ id: stored.run.checkpoints[1]!.id, phase: "after_superstep", nextNodeIds: ["lookup"] });
    // Negative control, same fresh process: the bare runner on a fresh runtime cannot find the carried tool.
    expect(report.control?.status).toBe("failed");
    expect(report.control?.error).toContain("lookup_order");
    // The app does not hold the tool until resumeWorkflow brings the workflow's own.
    expect(report.appHeldToolBefore).toBe(false);
    expect(report.appHoldsToolAfter).toBe(true);
    expect(report.resumed.status).toBe("succeeded");
    expectLookupServedBy(report.resumed, report.pid);
    // The answer finished in P1 before the kill; its redacted outcome is carried through the checkpoint.
    expectGuardedAnswer(report.resumed);
    expect(report.modelCalls).toBe(0);
    expect(report.saved).toEqual({ id: runId, status: "succeeded", runId });
    const final = (await store!.get(runId))!;
    expect(final.status).toBe("succeeded");
    expect(workflowRunLineageRunIds(final)).toEqual([runId, report.resumed.id]);
  }, 120_000);

  it("scripted (deterministic): after SIGKILL mid-answer, the carried strip-marker guardrail redacts in the fresh process", async () => {
    const paths = await workspace();
    const { runId, exit, stored } = await killP1AfterCheckpoint(1, paths);
    expect(exit.signal).toBe("SIGKILL");
    expect(stored.run.checkpoints).toHaveLength(1);
    expect(stored.run.checkpoints[0]).toMatchObject({ phase: "after_superstep", nextNodeIds: ["answer"] });

    const report = await runP2({ role: "p2", db: paths.db, runId, control: true }, paths.dir);
    // The control ran the answer on its own runtime, then failed on the tool it was never given.
    expect(report.control).toMatchObject({ status: "failed", modelCalls: 1 });
    expect(report.control?.error).toContain("lookup_order");
    expect(report.resumed.status).toBe("succeeded");
    // The answer ran in P2 (one model call there) and P2's own trace holds the redaction.
    expect(report.modelCalls).toBe(1);
    expect(report.guardrailEvents).toContainEqual(expect.objectContaining({ kind: "guardrail.redacted", guardrailId: "strip-marker" }));
    expectGuardedAnswer(report.resumed);
    expectLookupServedBy(report.resumed, report.pid);
    expect((await store!.get(runId))?.status).toBe("succeeded");
  }, 120_000);

  it("scripted (deterministic): before:['final'] pauses resumably, never failed nor an approval; a fresh process finishes the same run id", async () => {
    const paths = await workspace();
    const p1 = spawnDriver({ role: "p1", db: paths.db, traceFile: paths.traceFile, breakpoints: { before: ["final"] } }, paths.dir);
    drivers.push(p1);
    const exit = await p1.exited;
    expect(exit, p1.stderr()).toEqual({ code: 0, signal: null });
    const returned = p1.lines.at(-1)!;
    expect(returned).toMatchObject({ event: "returned", status: "waiting" });
    store = await SqliteWorkflowRunStore.open(paths.db);
    const paused = (await store.get(returned.runId)) as WorkflowRunRecord;

    const pause = workflowRunBreakpointPause(paused.run);
    expect(pause).toMatchObject({ kind: "breakpoint", before: ["final"], after: [], nextNodeIds: ["final"] });
    expect(pause?.checkpointId).toBe(paused.run.checkpoints.at(-1)!.id);
    expect(paused.run.checkpoints.at(-1)!.phase).toBe("after_superstep");
    expect(workflowApprovalQueue([paused])).toEqual([]);
    // What `omega workflow list --json` prints for the run, and the failed filter it offers.
    expect(summarizeWorkflowRunRecord(paused).status).toBe("waiting");
    expect(await store.list("failed")).toEqual([]);
    const p1Trace = await new FileTraceSink(paths.traceFile).list();
    expect(p1Trace.map((event) => event.kind)).not.toContain("workflow.failed");
    expect(p1Trace).toContainEqual(expect.objectContaining({ kind: "workflow.waiting", data: expect.objectContaining({ kind: "breakpoint" }) }));
    expectLookupServedBy(paused.run, returned.pid);

    const report = await runP2({ role: "p2", db: paths.db, runId: paused.id, control: false }, paths.dir);
    expect(report.pid).not.toBe(returned.pid);
    expect(report.breakpointPaused).toBe(true);
    expect(report.checkpoint.id).toBe(pause?.checkpointId);
    expect(report.resumed.status).toBe("succeeded");
    expect(report.traceKinds).not.toContain("workflow.failed");
    expect(report.saved).toEqual({ id: paused.id, status: "succeeded", runId: paused.id });
    const finished = (await store.get(paused.id))!;
    expect(finished.status).toBe("succeeded");
    expect(finished.createdAt).toBe(paused.createdAt);
    expect(step(finished.run, "final").output).toMatchObject({ name: "lookup_order", ok: true });
    expectGuardedAnswer(finished.run);
  }, 120_000);
});
