// A run killed with SIGKILL in the middle of a loop resumes in a fresh OS process at the pass it was in. Real processes
// run the sample from workflow-loops.fixture.ts; the only fakes are the two models, functionModel (deterministic: each
// reply is a function of the request), so the fresh process answers exactly as the first one would have.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteWorkflowRunStore } from "./sqlite.js";
import type { JsonObject } from "./types.js";
import type { AgentWorkflowRunOutput } from "./workflow.js";
import { BRIEF, type LoopP1Args, type LoopP1Line, type LoopP2Args, type LoopP2Report } from "./workflow-loops.fixture.js";

const fixturePath = fileURLToPath(new URL("./workflow-loops.fixture.ts", import.meta.url));
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function childEnv(dir: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OTEL_|OMEGA_TRACE|FI_)/.test(name)));
  return {
    ...env, HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "xdg-config"), XDG_DATA_HOME: path.join(dir, "xdg-data"),
    XDG_CACHE_HOME: path.join(dir, "xdg-cache"), XDG_STATE_HOME: path.join(dir, "xdg-state"), GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig")
  };
}

interface P1 { readonly child: ChildProcess; readonly lines: LoopP1Line[]; readonly started: Promise<LoopP1Line>; readonly stderr: () => string;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }> }

function spawnP1(args: LoopP1Args, dir: string): P1 {
  const child = spawn(process.execPath, ["--import", tsxLoader, fixturePath, JSON.stringify(args)], { cwd: dir, env: childEnv(dir), stdio: ["ignore", "pipe", "pipe"] });
  const lines: LoopP1Line[] = [];
  let out = "";
  let err = "";
  let onStarted: (line: LoopP1Line) => void = () => undefined;
  const started = new Promise<LoopP1Line>((resolve) => { onStarted = resolve; });
  child.stdout!.on("data", (chunk) => {
    out += String(chunk);
    let index: number;
    while ((index = out.indexOf("\n")) >= 0) {
      const line = JSON.parse(out.slice(0, index)) as LoopP1Line;
      out = out.slice(index + 1);
      lines.push(line);
      if (line.event === "started") onStarted(line);
    }
  });
  child.stderr!.on("data", (chunk) => { err += String(chunk); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  return { child, lines, started, stderr: () => err, exited };
}

async function runP2(args: LoopP2Args, dir: string): Promise<LoopP2Report> {
  const child = spawn(process.execPath, ["--import", tsxLoader, fixturePath, JSON.stringify(args)], { cwd: dir, env: childEnv(dir), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout!.on("data", (chunk) => { out += String(chunk); });
  child.stderr!.on("data", (chunk) => { err += String(chunk); });
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  if (code !== 0) throw new Error(`P2 exited ${code}: ${err}`);
  return JSON.parse(out.trim().split("\n").at(-1)!) as LoopP2Report;
}

let dir: string | undefined;
let store: SqliteWorkflowRunStore | undefined;
const drivers: P1[] = [];

afterEach(async () => {
  for (const driver of drivers.splice(0)) if (driver.child.exitCode === null) driver.child.kill("SIGKILL");
  store?.close();
  store = undefined;
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

/** Starts P1, waits until its run has `count` durable checkpoints, SIGKILLs it, and returns the run as stored. */
async function killP1After(count: number, approveAt: number | null) {
  dir = await mkdtemp(path.join(tmpdir(), "omega-loop-resume-"));
  await mkdir(path.join(dir, "home"), { recursive: true });
  const db = path.join(dir, "runs.sqlite");
  // The writer takes 1.5 s per draft, so P1 is inside the next pass's draft when the kill lands.
  const p1 = spawnP1({ role: "p1", db, approveAt, writerDelayMs: 1_500 }, dir);
  drivers.push(p1);
  const { runId, pid } = await p1.started;
  store = await SqliteWorkflowRunStore.open(db);
  const deadline = Date.now() + 60_000;
  for (;;) {
    const record = await store.get(runId);
    if (record !== undefined && record.run.checkpoints.length >= count) break;
    if (p1.child.exitCode !== null) throw new Error(`P1 exited before checkpoint ${count}: ${p1.stderr()}`);
    if (Date.now() > deadline) throw new Error(`checkpoint ${count} never became durable`);
    await sleep(20);
  }
  p1.child.kill("SIGKILL");
  const exit = await p1.exited;
  return { db, runId, pid, exit, stored: (await store.get(runId))! };
}

const passes = (run: AgentWorkflowRunOutput, nodeId: string) =>
  run.steps.filter((step) => step.nodeId === nodeId).map((step) => step.loopPasses?.map((item) => `${item.edgeId}:${item.pass}/${item.maxPasses}`).join(","));

describe("SIGKILL in the middle of a loop, resumed in a fresh process (functionModel, deterministic)", () => {
  it("killed in pass 2's draft: the fresh process runs passes 2 and 3 only, and the loop ends when approved at pass 3", async () => {
    const { db, runId, pid, exit, stored } = await killP1After(3, 3);
    expect(exit.signal).toBe("SIGKILL");
    // Three durable checkpoints: the brief, pass 1's draft, and pass 1's review going round to pass 2.
    expect(stored.run.steps.map((step) => step.nodeId)).toEqual(["brief", "draft", "review"]);
    const last = stored.run.checkpoints.at(-1)!;
    expect(last).toMatchObject({ phase: "after_superstep", superstep: 2, nextNodeIds: ["draft"], completedNodeIds: ["brief"] });
    expect(last.state.loops).toMatchObject({ revise: { pass: 2, maxPasses: 3, status: "running" } });

    const report = await runP2({ role: "p2", db, runId, approveAt: 3 }, dir!);
    expect(report.pid).not.toBe(pid);
    expect(report.checkpoint.id).toBe(last.id);
    expect(report.resumed.status).toBe("succeeded");
    // Only passes 2 and 3 ran in the fresh process: two drafts, two reviews.
    expect([report.writerCalls, report.reviewerCalls]).toEqual([2, 2]);
    expect(passes(report.resumed, "draft")).toEqual(["revise:1/3", "revise:2/3", "revise:3/3"]);
    expect(report.resumed.output).toEqual({ draft: `Draft v3: ${BRIEF}.`, verdict: "APPROVED" });
    expect(report.resumed.stopReason?.message).toBe('Finished: loop "revise" exit condition met at pass 3');
    // The step events of the fresh process carry the passes too.
    const started = report.events.filter((event) => event.kind === "workflow.step.started" && event.nodeId === "draft");
    expect(started.map((event) => event.loopPasses)).toEqual([[{ edgeId: "revise", pass: 2, maxPasses: 3 }], [{ edgeId: "revise", pass: 3, maxPasses: 3 }]]);
  }, 120_000);

  it("killed in pass 3's draft of a reviewer that never approves: the fresh process runs one pass and stops at the ceiling", async () => {
    const { db, runId, exit, stored } = await killP1After(5, null);
    expect(exit.signal).toBe("SIGKILL");
    expect(stored.run.checkpoints.at(-1)!.state.loops).toMatchObject({ revise: { pass: 3, status: "running" } });
    const report = await runP2({ role: "p2", db, runId, approveAt: null }, dir!);
    expect([report.writerCalls, report.reviewerCalls]).toEqual([1, 1]);
    expect(passes(report.resumed, "draft")).toEqual(["revise:1/3", "revise:2/3", "revise:3/3"]);
    expect(report.resumed.stopReason?.loops[0]).toMatchObject({ status: "exited", exit: { reason: "max_passes", pass: 3 } });
    expect(report.resumed.stopReason?.message).toBe('Finished: loop "revise" hit 3 passes');
    expect((report.resumed.output as JsonObject).draft).toBe(`Draft v3: ${BRIEF}.`);
  }, 120_000);
});
