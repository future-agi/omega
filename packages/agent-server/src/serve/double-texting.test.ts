// Double-texting on `omega serve`'s agent server in this process: the real front server, Studio and a real
// worker process running the serve-runtime fixture (no model; its `hold` tool counts executions inside
// the worker). Two clients start a run on one idle thread at the same instant, OMEGA_DOUBLE_TEXTING_TRIALS
// times per strategy (default 20; the live container test runs 100). This is the fake-detector for the
// busy-thread race: the new run's first event crosses to the worker, and without the thread's admission
// (packages/studio/src/threads/thread-admission.ts) two `reject` starts both ran and `enqueue` ran a pair at once.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { expectedFinishedHolds, runDoubleTextingTrials, type StrategyReport } from "../../e2e/double-texting-trials.js";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-runtime", import.meta.url));
const TRIALS = Number(process.env.OMEGA_DOUBLE_TEXTING_TRIALS ?? "20");
let dir: string;
let handle: AgentServerHandle;
let token: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-double-texting-"));
  token = mintServeToken();
  handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, "serve.sqlite"), env: { ...process.env, SERVE_DOUBLE_TEXTING_HOLD_MS: "150" } });
});
afterAll(async () => { await handle?.close(); await rm(dir, { recursive: true, force: true }); });

function expectClean(report: StrategyReport): void {
  expect(report.failures, report.strategy).toEqual([]);
  expect(report.passed, report.strategy).toBe(report.trials);
  expect(report.worker.maxConcurrent, `${report.strategy}: holds executing at once`).toBe(1);
  expect(report.worker.finished, report.strategy).toBe(expectedFinishedHolds(report));
  expect(report.worker.executingNow, report.strategy).toBe(0);
}

describe(`double-texting on omega serve (worker process, fixture without a model), ${TRIALS} trials per strategy`, { timeout: 600_000 }, () => {
  it("reject: one of each pair runs, the other is 409 thread_busy, every time", async () => {
    const [report] = await runDoubleTextingTrials({ baseUrl: handle.url, token }, TRIALS, ["reject"]);
    expectClean(report!);
  });

  it("enqueue: each pair runs strictly one after the other, every time", async () => {
    const [report] = await runDoubleTextingTrials({ baseUrl: handle.url, token }, TRIALS, ["enqueue"]);
    expectClean(report!);
  });

  it("interrupt: the first of each pair is cancelled and kept, the second succeeds, never both executing", async () => {
    const [report] = await runDoubleTextingTrials({ baseUrl: handle.url, token }, TRIALS, ["interrupt"]);
    expectClean(report!);
  });

  it("rollback: the first of each pair is deleted with a tombstone, the second succeeds, never both executing", async () => {
    const [report] = await runDoubleTextingTrials({ baseUrl: handle.url, token }, TRIALS, ["rollback"]);
    expectClean(report!);
  });

  it("busy thread: a second start while the first run's step executes; interrupt and rollback cut that step, never both executing", async () => {
    const reports = await runDoubleTextingTrials({ baseUrl: handle.url, token }, TRIALS, undefined, "busy");
    for (const report of reports) expectClean(report);
    // The first run was executing its hold when the second cancelled it: the hold was cut, not left running.
    for (const report of reports.filter((item) => item.strategy === "interrupt" || item.strategy === "rollback")) {
      expect(report.worker.aborted, report.strategy).toBeGreaterThan(0);
      expect(report.worker.started, report.strategy).toBe(report.worker.finished + report.worker.aborted);
    }
  });

  it("a thread run that names no strategy is enqueued (D9), and its policy says so", async () => {
    const client = new StudioClient({ baseUrl: handle.url, token });
    const thread = await client.createThread({ entryId: "hold" });
    const [first, second] = await Promise.all([
      client.runOnThread(thread.id, { input: "a" }, { background: true }), client.runOnThread(thread.id, { input: "b" }, { background: true })
    ]);
    expect([first!.status, second!.status].sort()).toEqual(["queued", "running"]);
    expect(first!.policy).toMatchObject({ multitaskStrategy: "enqueue" });
    const joined = await Promise.all([client.join(first!.id), client.join(second!.id)]);
    expect(joined.map((run) => run.status)).toEqual(["succeeded", "succeeded"]);
  });
});
