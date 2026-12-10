import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition, ToolExecutionContext } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { removeStage } from "./sandbox-stage.js";
import type { OmegaAgentEvent, OmegaAgentRunResult, OmegaAgentSandboxBackend, OmegaAgentSandboxRunRequest, OmegaAgentSandboxRunResult } from "./types.js";
import { agentId, call, cleanup, within, workspace } from "./phase3.fixture.js";

// Observe the actual bound definitions passed to Core, without replacing their executions or abort race.
// A fresh context below probes host admission independently of Core's already-aborted child signal.
const observed = vi.hoisted(() => ({
  executions: [] as { tool: ToolDefinition; context: ToolExecutionContext }[]
}));
vi.mock("@omega/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/core")>();
  return { ...actual, createOmega: (options: Parameters<typeof actual.createOmega>[0]) => actual.createOmega({
    ...options, tools: options.tools?.map((tool) => ({ ...tool,
      execute: (input, context) => { observed.executions.push({ tool, context }); return tool.execute(input, context); }
    }))
  }) };
});
vi.mock("./sandbox-stage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sandbox-stage.js")>();
  return { ...actual, removeStage: vi.fn(actual.removeStage) };
});
const realStage = await vi.importActual<typeof import("./sandbox-stage.js")>("./sandbox-stage.js");
const dirs: string[] = [];
const unhandled: unknown[] = [];
const onUnhandled = (error: unknown) => { unhandled.push(error); };
beforeEach(() => {
  observed.executions.length = 0; unhandled.length = 0;
  vi.mocked(removeStage).mockReset().mockImplementation(realStage.removeStage);
  process.on("unhandledRejection", onUnhandled);
});
afterEach(async () => {
  await nextTurn();
  process.removeListener("unhandledRejection", onUnhandled);
  vi.restoreAllMocks();
  await cleanup(dirs);
  expect(unhandled).toEqual([]);
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
const ok = (): OmegaAgentSandboxRunResult => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, cancelled: false, truncated: false });
function fakeBackend(run: (request: OmegaAgentSandboxRunRequest) => Promise<OmegaAgentSandboxRunResult>): OmegaAgentSandboxBackend & { calls: OmegaAgentSandboxRunRequest[] } {
  const calls: OmegaAgentSandboxRunRequest[] = [];
  return { kind: "fake", networkDisabled: true, description: "Deferred in-process cancellation fixture.", calls,
    run: (request) => { calls.push(request); return run(request); } };
}
async function untilAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}
function finalization() {
  const entered = deferred(); let startedAt = 0;
  const abort = AbortController.prototype.abort;
  const spy = vi.spyOn(AbortController.prototype, "abort").mockImplementation(function (this: AbortController, reason?: unknown) {
    // This call happens even when the invocation was already canceled. Do not advance time at tool abort.
    if (reason instanceof Error && reason.message === "Invocation settled") {
      startedAt = performance.now(); entered.resolve();
    }
    return abort.call(this, reason);
  });
  return { entered: entered.promise, elapsed: () => performance.now() - startedAt, restore: () => spy.mockRestore() };
}
function holdCleanup(failure?: Error) {
  const entered = deferred(), release = deferred(), removed = deferred();
  vi.mocked(removeStage).mockImplementation(async (stage) => {
    entered.resolve();
    await release.promise;
    try { await realStage.removeStage(stage); if (failure) throw failure; }
    finally { removed.resolve(); }
  });
  return { entered: entered.promise, release: release.resolve, removed: removed.promise };
}
const shellProvider = () => functionModel({ respond: () => ({ toolCalls: [call("s", "sandbox_shell", { command: "wait" })] }) });
const specialist = (name: string) => ({ name, description: "Runs the fixture command", instructions: "Run one command.", tools: ["sandbox_shell"] });
function specialistProvider(names: string[]) {
  return functionModel({ respond: (request) => agentId(request) === "omega-agents-application"
    ? { toolCalls: names.map((name) => call(name, "omega_delegate", { agent: name, task: "Run the command." })) }
    : { toolCalls: [call("s", "sandbox_shell", { command: agentId(request) })] } });
}
async function streamResult(handle: Awaited<ReturnType<typeof createOmegaAgent>>, signal: AbortSignal, events: OmegaAgentEvent[]) {
  let result: OmegaAgentRunResult | undefined;
  for await (const event of handle.stream({ task: "Wait.", signal })) {
    events.push(event); if (event.type === "finish") result = event.result;
  }
  if (!result) throw new Error("missing finish event");
  return result;
}

describe("invocation-owned sandbox cancellation drain", () => {
  it.each(["run", "stream"] as const)("NEW-HOST-DRAIN waits for finally cleanup before canceled %s and close", async (mode) => {
    const root = await workspace(dirs), entered = deferred(), cleanupGate = holdCleanup(), finalizer = finalization();
    const backend = fakeBackend(async (request) => {
      await writeFile(path.join(request.outputHostDir, "partial.txt"), "discard this output");
      entered.resolve(); await untilAbort(request.signal);
      return { ...ok(), cancelled: true };
    });
    const handle = await createOmegaAgent({ provider: shellProvider(), workspaceRoot: root, persistence: "ephemeral",
      approval: () => true, sandbox: { backend, outputDir: "out" } });
    const stop = new AbortController(), events: OmegaAgentEvent[] = [];
    let settled = false, closed = false;
    const running = (mode === "run" ? handle.run({ task: "Wait.", signal: stop.signal }) : streamResult(handle, stop.signal, events))
      .then((result) => { settled = true; return result; });
    let closing: Promise<void> | undefined;
    try {
      await within(entered.promise, 5_000, "backend entry"); stop.abort(new Error("stop"));
      await within(cleanupGate.entered, 5_000, "cleanup entry"); await finalizer.entered;
      closing = handle.close().then(() => { closed = true; });
      await nextTurn();
      // RED: the base settles the run/finish/close while removeStage is still held.
      expect(settled).toBe(false); expect(closed).toBe(false);
      expect(events.some((event) => event.type === "finish")).toBe(false);
      cleanupGate.release();
      const result = await within(running, 3_000, "drained cancellation");
      await closing;
      expect(result.status).toBe("canceled"); expect(result.budget).toBeUndefined();
      expect(result.error).not.toMatch(/sandbox_shell .*?(unresolved|failed)/);
      expect(await readdir(root)).not.toContain("out");
      expect(await readdir(path.join(root, ".omega", "agents", "sandbox"))).toEqual([]);
      if (mode === "stream") expect(events.filter((event) => event.type === "finish")).toHaveLength(1);
    } finally {
      stop.abort(); cleanupGate.release(); await running; await handle.close(); await cleanupGate.removed;
    }
  });

  it.each(["ephemeral", "local"] as const)("NEW-HOST-BOUND reports two pending sandboxes under one deadline (%s)", async (persistence) => {
    const root = await workspace(dirs), entered = deferred(), release = deferred(), removed = deferred(), finalizer = finalization();
    let arrivals = 0, removals = 0;
    const backend = fakeBackend(async () => { if (++arrivals === 2) entered.resolve(); await release.promise; return ok(); });
    vi.mocked(removeStage).mockImplementation(async (stage) => {
      await realStage.removeStage(stage); if (++removals === 2) removed.resolve();
    });
    const names = ["first-worker", "second-worker"];
    const handle = await createOmegaAgent({ provider: specialistProvider(names), workspaceRoot: root, persistence,
      approval: () => true, sandbox: { backend, outputDir: "out" }, delegation: { subagents: names.map(specialist), maxConcurrent: 2 } });
    const stop = new AbortController();
    const running = handle.run({ task: "Run both.", signal: stop.signal, ...(persistence === "local" ? { sessionId: "sandbox-bound" } : {}) });
    try {
      await within(entered.promise, 5_000, "both specialist backends"); stop.abort(new Error("stop")); await finalizer.entered;
      const result = await within(running, 3_000, "one shared sandbox deadline");
      // Real time is measured only from finalizer entry, not from provider/FS setup.
      expect(finalizer.elapsed()).toBeLessThan(3_000);
      expect(result.status).toBe("canceled"); expect(result.budget).toBeUndefined();
      // RED: the base has no host-owned unresolved diagnostic (and returns before 1500ms).
      expect(result.error).toContain("sandbox_shell staging cleanup unresolved (2 execution(s) pending after 2000ms)");
      expect(finalizer.elapsed()).toBeGreaterThan(1_500);
      if (persistence === "local") {
        expect(result.session?.uncommittedTools).toContain("sandbox_shell staging cleanup unresolved (2 execution(s) pending after 2000ms)");
        expect(result.session?.execution).toBe("interrupted");
      }
      expect(vi.mocked(removeStage)).not.toHaveBeenCalled();
      expect(await readdir(path.join(root, ".omega", "agents", "sandbox"))).toHaveLength(2);
    } finally {
      stop.abort(); release.resolve(); await running; await handle.close();
      if (arrivals === 2) await within(removed.promise, 5_000, "late staging removal");
    }
  }, 15_000);

  it.each([false, true])("NEW-HOST-REJECTION distinguishes the abort reason from cleanup failure (failure=%s)", async (failCleanup) => {
    const root = await workspace(dirs), entered = deferred(), finalizer = finalization();
    const cleanupGate = holdCleanup(failCleanup ? new Error("synthetic cleanup rejection") : undefined);
    const backend = fakeBackend(async (request) => { entered.resolve(); await untilAbort(request.signal); throw request.signal.reason; });
    const handle = await createOmegaAgent({ provider: shellProvider(), workspaceRoot: root, persistence: "ephemeral",
      approval: () => true, sandbox: { backend, outputDir: "out" } });
    const stop = new AbortController(), reason = new Error("original cancellation reason");
    const running = handle.run({ task: "Wait.", signal: stop.signal });
    try {
      await within(entered.promise, 5_000, "backend entry"); stop.abort(reason);
      await cleanupGate.entered; await finalizer.entered; await nextTurn();
      cleanupGate.release();
      const result = await within(running, 3_000, "rejection observation");
      await cleanupGate.removed; await nextTurn();
      expect(result.status).toBe("canceled"); expect(result.budget).toBeUndefined();
      expect(result.error).toContain(reason.message);
      if (failCleanup) {
        // RED: the base loses this distinct rejection after Core's abort race has settled.
        expect(result.error).toContain("sandbox_shell execution/cleanup failed after cancellation (1 execution(s)); staging cleanup not confirmed");
      } else expect(result.error).not.toMatch(/staging cleanup|execution\/cleanup failed/);
      expect(unhandled).toEqual([]);
    } finally {
      stop.abort(); cleanupGate.release(); await running; await handle.close(); await cleanupGate.removed;
    }
  });

  it("NEW-HOST-OWNERSHIP joins the specialist's original body and closes late sandbox admission", async () => {
    const root = await workspace(dirs), entered = deferred(), finalizer = finalization();
    const cleanupGate = holdCleanup();
    const backend = fakeBackend(async (request) => {
      if (request.command === "late") return ok();
      entered.resolve(); await untilAbort(request.signal); return ok();
    });
    const handle = await createOmegaAgent({ provider: specialistProvider(["worker"]), workspaceRoot: root, persistence: "ephemeral",
      approval: () => true, sandbox: { backend, outputDir: "out" }, delegation: { subagents: [specialist("worker")] } });
    const stop = new AbortController(); let settled = false;
    const running = handle.run({ task: "Delegate.", signal: stop.signal }).then((result) => { settled = true; return result; });
    try {
      await within(entered.promise, 5_000, "specialist entry"); stop.abort(new Error("stop"));
      await cleanupGate.entered; await finalizer.entered; await nextTurn();
      // RED: specialist Core completion is not the original sandbox body's completion.
      expect(settled).toBe(false);
      const execution = observed.executions.find(({ tool }) => tool.name === "sandbox_shell")!;
      expect(execution.context.agent.id).toBe("worker");
      await expect(Promise.resolve().then(() => execution.tool.execute({ command: "late" },
        { ...execution.context, signal: new AbortController().signal }))).rejects.toThrow("Sandbox execution cannot start after invocation finalization begins");
      expect(backend.calls).toHaveLength(1);
      cleanupGate.release();
      const result = await within(running, 3_000, "specialist drain");
      expect(result.status).toBe("canceled"); expect(result.error).not.toMatch(/sandbox_shell .*?(unresolved|failed)/);
    } finally {
      stop.abort(); cleanupGate.release(); await running; await handle.close(); await cleanupGate.removed;
    }
  });

  it("NEW-HOST-OWNERSHIP keeps a late rejection after the deadline out of the next invocation", async () => {
    const root = await workspace(dirs), firstEntered = deferred(), secondEntered = deferred();
    const firstRelease = deferred(), secondRelease = deferred(), firstRemoved = deferred(), secondRemoved = deferred();
    let command = "first", firstNonce = "";
    const backend = fakeBackend(async (request) => {
      if (request.command === "first") { firstNonce = request.stageNonce; firstEntered.resolve(); await firstRelease.promise; }
      else { secondEntered.resolve(); await secondRelease.promise; }
      return ok();
    });
    vi.mocked(removeStage).mockImplementation(async (stage) => {
      await realStage.removeStage(stage);
      if (stage.nonce === firstNonce) { firstRemoved.resolve(); throw new Error("late cleanup rejection from first invocation"); }
      secondRemoved.resolve();
    });
    const provider = functionModel({ respond: () => ({ toolCalls: [call("s", "sandbox_shell", { command })] }) });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral", approval: () => true, sandbox: { backend, outputDir: "out" } });
    const firstStop = new AbortController(), secondStop = new AbortController();
    const firstRun = handle.run({ task: "First.", signal: firstStop.signal });
    let secondRun: Promise<OmegaAgentRunResult> | undefined;
    try {
      await within(firstEntered.promise, 5_000, "first backend"); firstStop.abort(new Error("first stop"));
      const first = await within(firstRun, 3_000, "first deadline");
      // RED: no unresolved snapshot is retained by the base.
      expect(first.error).toContain("sandbox_shell staging cleanup unresolved");
      const snapshot = JSON.stringify(first);
      command = "second";
      const finalizer = finalization();
      secondRun = handle.run({ task: "Second.", signal: secondStop.signal });
      await within(secondEntered.promise, 5_000, "second backend"); secondStop.abort(new Error("second stop"));
      await finalizer.entered;
      firstRelease.resolve(); await firstRemoved.promise; await nextTurn();
      secondRelease.resolve();
      const second = await within(secondRun, 3_000, "second invocation drain");
      await secondRemoved.promise; await nextTurn();
      expect(second.status).toBe("canceled"); expect(second.budget).toBeUndefined();
      expect(second.error).toBe("second stop");
      expect(JSON.stringify(first)).toBe(snapshot);
      expect(unhandled).toEqual([]);
    } finally {
      firstStop.abort(); secondStop.abort(); firstRelease.resolve(); secondRelease.resolve();
      await firstRun; await secondRun; await handle.close(); await firstRemoved.promise;
      if (secondRun) await secondRemoved.promise;
    }
  }, 15_000);

  it("NEW-HOST-OWNERSHIP arms no drain timer and never touches staging when no sandbox is configured", async () => {
    // Every invocation reaches the same finalization drain; without a configured sandbox it has nothing to join,
    // so it must not arm the 2000 ms deadline or call removeStage. Only the configured sandbox object is ever
    // tracked (create.ts compares tool identity), so no other tool can enter the drain.
    const root = await workspace(dirs);
    const timers = vi.spyOn(globalThis, "setTimeout");
    const handle = await createOmegaAgent({ provider: functionModel({ respond: () => "done" }), workspaceRoot: root, persistence: "ephemeral" });
    try {
      const result = await within(handle.run("Answer."), 5_000, "no-sandbox run");
      expect(result.status).toBe("completed");
      expect(result.error).toBeUndefined();
      expect(timers.mock.calls.filter((args) => args[1] === 2_000)).toEqual([]);
      expect(vi.mocked(removeStage)).not.toHaveBeenCalled();
    } finally {
      await within(handle.close(), 5_000, "handle close");
    }
  }, 15_000);
});
