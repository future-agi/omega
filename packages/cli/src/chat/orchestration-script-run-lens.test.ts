import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore, InMemoryOmegaDurableTaskJournalStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL } from "./background-script-lane.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { OrchestrationHostError, type OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import { createBackgroundLaneLauncher, type OrchestrationBackgroundRuntime } from "./orchestration-script-lanes.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { defaultOrchestrationProcessProbe, orchestrationAgentFingerprint, orchestrationAgentStartedRecord, orchestrationArgsHash, orchestrationCallStepId, orchestrationRunHeaderRecord, orchestrationScriptHash } from "./orchestration-script-journal.js";
import { resolveOrchestrationScriptLimits } from "./orchestration-script-limits.js";
import { FakeLaneLauncher, RUN_A, RUN_B, TEST_ROSTER, runTestScript, startTestRun, throwingLauncher } from "./orchestration-script.test-helper.js";

const procStats = vi.hoisted(() => new Map<string, string>());
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((file: unknown, ...options: unknown[]) => {
    const fixture = typeof file === "string" ? procStats.get(file) : undefined;
    return fixture ?? (real.readFileSync as (...args: unknown[]) => unknown)(file, ...options);
  }) as typeof real.readFileSync;
  return { ...real, readFileSync, default: { ...real, readFileSync } };
});

const ONE = "return await agent('x');";
const approval = { scriptSha256: orchestrationScriptHash(ONE) };

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  procStats.clear();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fileJournalPath(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-script-lens-"));
  dirs.push(dir);
  return path.join(dir, "journal.json");
}

function latch(): { promise: Promise<void>; resolve(): void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, resolve: release };
}

async function seedOwnerlessLane(journal: FileOmegaDurableTaskJournalStore, attempts: readonly number[]) {
  const agent = TEST_ROSTER.find(({ id }) => id === "researcher")!;
  const agentFingerprint = orchestrationAgentFingerprint(agent);
  const call = { agent: agent.id, prompt: "x", key: null, occ: 0, agentFingerprint };
  const stepId = orchestrationCallStepId({ agent: call.agent, prompt: call.prompt, occ: call.occ }, agentFingerprint);
  for (const attempt of attempts) {
    await journal.save(orchestrationRunHeaderRecord({
      runId: RUN_A, attempt, scriptHash: orchestrationScriptHash(ONE), argsHash: orchestrationArgsHash(null),
      limits: resolveOrchestrationScriptLimits({}), rosterIds: [agent.id]
    }));
    await journal.save(orchestrationAgentStartedRecord({ runId: RUN_A, attempt, stepId, call }));
  }
  return { call, stepId };
}

describe("orchestration run semantics", () => {
  it("B-1: a second process cannot launch a replacement for a live owner's detached lane", async () => {
    const journalPath = await fileJournalPath();
    const firstJournal = new FileOmegaDurableTaskJournalStore(journalPath);
    const secondJournal = new FileOmegaDurableTaskJournalStore(journalPath);
    const firstIdentity = { pid: 1001, startTime: "first-process" };
    const secondIdentity = { pid: 1002, startTime: "second-process" };
    const self = vi.spyOn(defaultOrchestrationProcessProbe, "self").mockReturnValue(firstIdentity);
    const probe = vi.spyOn(defaultOrchestrationProcessProbe, "startTimeOf").mockImplementation((pid) => {
      return pid === firstIdentity.pid ? firstIdentity.startTime : secondIdentity.startTime;
    });
    const launched = latch();
    const first = await startTestRun({
      script: ONE,
      journal: firstJournal,
      launcher: {
        async launch(_request, signal) {
          launched.resolve();
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          return { status: "detached" };
        }
      }
    });
    await launched.promise;
    first.handle.abort("wait_elapsed");
    expect(await first.handle.settled).toMatchObject({ status: "paused", reason: "wait_elapsed" });
    expect(await firstJournal.list({ stepKind: "activity" })).toMatchObject([{ status: "started" }]);

    self.mockReturnValue(secondIdentity);
    const second = new FakeLaneLauncher();
    const before = await secondJournal.list();
    expect(await runTestScript({ script: ONE, journal: secondJournal, launcher: second })).toMatchObject({ status: "refused", reason: "run_locked", attempt: 0 });
    expect(second.launches).toHaveLength(0);
    expect(await secondJournal.list()).toEqual(before);

    // A reused PID is not the process that started the lane.
    probe.mockReturnValue("different-start-time");
    expect(await runTestScript({ script: ONE, journal: secondJournal, launcher: second })).toMatchObject({ status: "done", result: "answer:x" });
    expect(second.launches).toHaveLength(1);
  });

  it("RUN-2: reports unknown ownership instead of replacing an unfinished legacy lane", async () => {
    const journal = new FileOmegaDurableTaskJournalStore(await fileJournalPath());
    const agent = TEST_ROSTER.find(({ id }) => id === "researcher")!;
    const agentFingerprint = orchestrationAgentFingerprint(agent);
    const call = { agent: agent.id, prompt: "x", key: null, occ: 0, agentFingerprint };
    const stepId = orchestrationCallStepId({ agent: call.agent, prompt: call.prompt, occ: call.occ }, agentFingerprint);
    await journal.save(orchestrationRunHeaderRecord({
      runId: RUN_A, attempt: 1, scriptHash: orchestrationScriptHash(ONE), argsHash: orchestrationArgsHash(null),
      limits: resolveOrchestrationScriptLimits({}), rosterIds: [agent.id]
    }));
    await journal.save(orchestrationAgentStartedRecord({ runId: RUN_A, attempt: 1, stepId, call }));
    const before = await journal.list();
    expect(before.find((record) => record.stepId === stepId)?.metadata).toEqual({ attempt: 1 });

    // This launcher has no local lane to adopt and cannot establish whether the old lane is still running.
    const launcher = new FakeLaneLauncher();
    const resumed = await runTestScript({ script: ONE, journal, launcher });
    expect(resumed).toMatchObject({ status: expect.stringMatching(/^(paused|refused)$/u), error: expect.stringMatching(/owner/iu) });
    expect(launcher.launches).toHaveLength(0);
    expect(await journal.list()).toEqual(before);
  });

  it("RUN-2: cannot adopt an earlier attempt's task for a newer unfinished lane", async () => {
    const journalPath = await fileJournalPath();
    const journal = new FileOmegaDurableTaskJournalStore(journalPath);
    const { call, stepId } = await seedOwnerlessLane(journal, [1, 2]);
    const tasks: ChatBackgroundTask[] = [];
    const start = vi.fn<OrchestrationBackgroundRuntime["startBackgroundTaskFromTool"]>(async (spec) => {
      tasks.push({
        id: "bg-1", target: spec.agentId, task: spec.task, status: "done", result: "answer for attempt 1",
        startedAt: "2026-01-01T00:00:00.000Z", carriedTurns: 0, promise: Promise.resolve(),
        ...(spec.scriptLane !== undefined ? { scriptLane: spec.scriptLane } : {})
      });
      return { ok: true, id: "bg-1" };
    });
    const runtime = { startBackgroundTaskFromTool: start, getBackgroundTasks: () => tasks };
    const options = { runId: RUN_A, journalPath, carryHistory: false };
    await expect(createBackgroundLaneLauncher(runtime, options).launch(
      { runId: RUN_A, stepId, agentId: call.agent, prompt: call.prompt }, new AbortController().signal, { attempt: 1 }
    )).resolves.toMatchObject({ status: "succeeded", text: "answer for attempt 1" });

    const before = await journal.list();
    const resumed = await runTestScript({ script: ONE, journal, launcher: createBackgroundLaneLauncher(runtime, options) });
    expect(resumed).toMatchObject({ status: "refused", reason: "run_locked", attempt: 0 });
    expect(await journal.list()).toEqual(before);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it.each(["cancelled", "failed"] as const)("RUN-2: retries an ownerless lane after the matching local task is %s", async (status) => {
    const journalPath = await fileJournalPath();
    const journal = new FileOmegaDurableTaskJournalStore(journalPath);
    const { call, stepId } = await seedOwnerlessLane(journal, [1]);
    const tasks: ChatBackgroundTask[] = [{
      id: "bg-1", target: call.agent, task: call.prompt, status, error: `old lane ${status}`,
      startedAt: "2026-01-01T00:00:00.000Z", carriedTurns: 0, promise: Promise.resolve(),
      scriptLane: { protocol: CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL, runId: RUN_A, stepId }
    }];
    const start = vi.fn<OrchestrationBackgroundRuntime["startBackgroundTaskFromTool"]>(async (spec) => {
      tasks.push({
        id: "bg-2", target: spec.agentId, task: spec.task, status: "done", result: "retry answer",
        startedAt: "2026-01-01T00:00:00.000Z", carriedTurns: 0, promise: Promise.resolve(),
        ...(spec.scriptLane !== undefined ? { scriptLane: spec.scriptLane } : {})
      });
      return { ok: true, id: "bg-2" };
    });
    const runtime = { startBackgroundTaskFromTool: start, getBackgroundTasks: () => tasks };
    const launcher = createBackgroundLaneLauncher(runtime, { runId: RUN_A, journalPath, carryHistory: false });

    expect(await runTestScript({ script: ONE, journal, launcher })).toMatchObject({
      status: "done", attempt: 2, result: "retry answer", counts: { launched: 1, replayed: 0 }
    });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("RUN-2: an unindexed terminal task does not establish ownership for a step with multiple attempts", async () => {
    const journalPath = await fileJournalPath();
    const journal = new FileOmegaDurableTaskJournalStore(journalPath);
    const { call, stepId } = await seedOwnerlessLane(journal, [1, 2]);
    const start = vi.fn<OrchestrationBackgroundRuntime["startBackgroundTaskFromTool"]>();
    const runtime = {
      startBackgroundTaskFromTool: start,
      getBackgroundTasks: (): ChatBackgroundTask[] => [{
        id: "bg-1", target: call.agent, task: call.prompt, status: "failed", error: "old attempt failed",
        startedAt: "2026-01-01T00:00:00.000Z", carriedTurns: 0, promise: Promise.resolve(),
        scriptLane: { protocol: CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL, runId: RUN_A, stepId }
      }]
    };
    const launcher = createBackgroundLaneLauncher(runtime, { runId: RUN_A, journalPath, carryHistory: false });

    const before = await journal.list();
    expect(await runTestScript({ script: ONE, journal, launcher })).toMatchObject({ status: "refused", reason: "run_locked", attempt: 0 });
    expect(await journal.list()).toEqual(before);
    expect(start).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "linux")("RUN-3: a Linux zombie cannot keep a detached lane locked", async () => {
    const journal = new FileOmegaDurableTaskJournalStore(await fileJournalPath());
    const agent = TEST_ROSTER.find(({ id }) => id === "researcher")!;
    const agentFingerprint = orchestrationAgentFingerprint(agent);
    const call = { agent: agent.id, prompt: "x", key: null, occ: 0, agentFingerprint };
    const stepId = orchestrationCallStepId({ agent: call.agent, prompt: call.prompt, occ: call.occ }, agentFingerprint);
    await journal.save(orchestrationRunHeaderRecord({
      runId: RUN_A, attempt: 1, scriptHash: orchestrationScriptHash(ONE), argsHash: orchestrationArgsHash(null),
      limits: resolveOrchestrationScriptLimits({}), rosterIds: [agent.id]
    }));
    const pid = 2_000_000_000;
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const ticks = "123456";
    const statFile = `/proc/${pid}/stat`;
    const setState = (state: "S" | "Z") => procStats.set(statFile, `${pid} (fixture) ${state} ${Array(18).fill(0).join(" ")} ${ticks} 0\n`);
    setState("S");
    const owner = { pid, startTime: `linux:${bootId}:${ticks}` };
    await journal.save(orchestrationAgentStartedRecord({ runId: RUN_A, attempt: 1, stepId, call, owner }));

    const launcher = new FakeLaneLauncher();
    const input = { script: ONE, journal, launcher };
    expect(await runTestScript(input)).toMatchObject({ status: "refused", reason: "run_locked" });
    expect(launcher.launches).toHaveLength(0);

    // The PID and start time match, but a zombie cannot run, publish an answer, or own a lane.
    setState("Z");
    expect(await runTestScript(input)).toMatchObject({ status: "done", result: "answer:x" });
    expect(launcher.launches).toHaveLength(1);
  });

  it.each(["start", "deliver"] as const)("B-2: stopping while the child is waiting on %s journals a resumable pause", async (step) => {
    const controller = new AbortController();
    const entered = latch();
    const inner = createInlineInterpreterHost();
    const host: OrchestrationInterpreterHost = {
      kind: "child-process",
      async open(input, options) {
        const session = await inner.open(input, options);
        // Mirror the child host's rejection when its abort handler kills a pending exchange.
        const pending = (): Promise<never> => new Promise((_, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new OrchestrationHostError("sandbox_crashed", "the run was aborted")), { once: true });
          entered.resolve();
        });
        return {
          start: step === "start" ? pending : () => session.start(),
          deliver: step === "deliver" ? pending : (i, outcome) => session.deliver(i, outcome),
          dispose: () => session.dispose()
        };
      }
    };
    const launcher = new FakeLaneLauncher();
    const { handle, journal } = await startTestRun({ script: ONE, host, launcher, signal: controller.signal });
    await entered.promise;
    controller.abort();
    expect(await handle.settled).toMatchObject({ status: "paused", reason: "aborted" });
    expect((await journal.list({ stepId: "run/final/1" }))[0]?.result).toMatchObject({ status: "paused", reason: "aborted" });

    const resumed = await runTestScript({ script: ONE, journal, launcher });
    expect(resumed).toMatchObject({ status: "done", result: "answer:x" });
    expect(launcher.launches).toHaveLength(1);
  });

  it("B-3: a cancellation before calling the launcher leaves the lane budget available on resume", async () => {
    const controller = new AbortController();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const save = journal.save.bind(journal);
    vi.spyOn(journal, "save").mockImplementation(async (record) => {
      const saved = await save(record);
      if (record.status === "started" && record.stepKind === "activity") controller.abort();
      return saved;
    });
    const launcher = new FakeLaneLauncher();
    const input = { script: ONE, journal, launcher, limits: { maxAgents: 1 }, extra: { approval, resume: { sessionId: "chat", principalId: "user" } } };
    expect(await runTestScript({ ...input, signal: controller.signal })).toMatchObject({ status: "paused", reason: "aborted" });
    expect(launcher.launches).toHaveLength(0);
    expect(await runTestScript({ ...input, retryFailed: false })).toMatchObject({ status: "done", result: "answer:x" });
    expect(launcher.launches).toHaveLength(1);
  });

  it("B-4: a file journal belonging to another run refuses resume before opening the interpreter", async () => {
    const journalPath = await fileJournalPath();
    const journal = new FileOmegaDurableTaskJournalStore(journalPath);
    const extra = { approval, resume: { freshApproval: true, sessionId: "chat", principalId: "user" } };
    expect(await runTestScript({ script: ONE, runId: RUN_B, journal, launcher: new FakeLaneLauncher(), extra })).toMatchObject({ status: "done" });
    const before = await journal.list();
    const launcher = throwingLauncher();
    const host = createInlineInterpreterHost();
    const open = vi.spyOn(host, "open");
    const result = await runTestScript({ script: ONE, runId: RUN_A, journal: new FileOmegaDurableTaskJournalStore(journalPath), launcher, host, extra });
    expect(result).toMatchObject({ status: "refused", reason: "journal_binding_mismatch", attempt: 0 });
    expect(open).not.toHaveBeenCalled();
    expect(launcher.calls()).toBe(0);
    expect(await journal.list()).toEqual(before);
  });
});
