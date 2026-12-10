import childProcess, { type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { TraceEvent } from "@omega/core";
import { runAttempts, type AttemptFactory } from "./run-attempts.js";

vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return { ...core, traceEventDetail: (event: TraceEvent) => {
    if (event.id === "invalid-check") return { arguments: { command: "bash test_invalid.sh -\0" } };
    if (event.id === "peer-check") return { arguments: { command: "bash test_peer.sh" } };
    return core.traceEventDetail(event);
  } };
});

it("treats a synchronous spawn error as a failed check and joins the peer check", async () => {
  const dir = mkdtempSync(join(tmpdir(), "attempts-check-spawn-"));
  const spawn = childProcess.spawn;
  let peer: ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  let badSpawn = false;
  const spy = vi.spyOn(childProcess, "spawn").mockImplementation(((...args: Parameters<typeof spawn>) => {
    if (args[1]?.[1]?.includes("\0")) badSpawn = true;
    const child = spawn(...args);
    if (args[1]?.[1] === "bash test_peer.sh") {
      peer = child;
      closed = new Promise((resolve) => child.once("close", () => resolve()));
    }
    return child;
  }) as typeof spawn);
  syncBuiltinESMExports();
  const factory: AttemptFactory = ({ index, traceSinks }) => ({ async runTask(input) {
    const startedAtMs = Date.now();
    const id = index === 0 ? "peer-check" : "invalid-check";
    writeFileSync(join(input.workdir!, index === 0 ? "test_peer.sh" : "test_invalid.sh"), index === 0 ? "sleep 0.2\n" : "exit 0\n");
    for (const sink of traceSinks) sink.record({ id, kind: "tool.started", data: { name: "shell" },
      runId: "fixture", traceId: "fixture", sequence: 0, timestamp: new Date().toISOString() });
    return { taskId: input.taskId, status: "completed", output: id, turns: 1, toolCalls: 0, toolsUsed: [],
      toolFailures: 0, artifacts: [], startedAtMs, endedAtMs: Date.now() };
  } });
  try {
    const run = await runAttempts(factory, { taskId: "spawn", goal: "Run the checks", workdir: dir },
      { attempts: 2, budgetUsd: 1, budgetMs: 5000, checkTimeoutMs: 2000, graderPaths: [] });
    expect(badSpawn).toBe(true);
    expect(peer?.exitCode).toBe(0);
    expect(() => process.kill(peer!.pid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(run.result).toMatchObject({ status: "completed", output: "peer-check" });
    expect(run.attempts).toMatchObject({ selectedIndex: 0, attemptsPassedOwnCheck: 1, selectorRanTests: true });
  } finally {
    if (peer?.pid !== undefined && peer.exitCode === null && peer.signalCode === null) {
      try { process.kill(-peer.pid, "SIGKILL"); } catch { /* exited */ }
    }
    await closed;
    spy.mockRestore();
    syncBuiltinESMExports();
    rmSync(dir, { force: true, recursive: true });
  }
});
