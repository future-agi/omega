import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  FileOmegaDurableTaskJournalStore,
  type OmegaDurableTaskJournalStore
} from "../../../durable-task-journal-store.js";
import type { RunOutput } from "../../../types.js";
import {
  OMEGA_MANAGED_NESTED_RUNTIME_CAPABILITIES_PROTOCOL,
  OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL,
  createBoundedManagedNestedAgentRuntime,
  type ManagedNestedAgentRunInput,
  type ManagedNestedRuntimeCheckpointAuthority
} from "./nested-runtime.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

describe("bounded managed nested runtime", () => {
  it("serializes by declared capacity and reports the actual scheduling contract", async () => {
    const calls: string[] = [];
    let releaseFirst: () => void = () => void 0;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted: () => void = () => void 0;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let active = 0;
    let maxActive = 0;
    const runtime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      execute: async (input) => {
        calls.push(input.agentId);
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (input.agentId === "alpha") {
          firstStarted();
          await firstBlocked;
        }
        active -= 1;
        return outputFor(input);
      }
    });

    const alpha = runtime.run(runInput("alpha"));
    await started;
    const beta = runtime.run(runInput("beta"));
    await Promise.resolve();

    expect(calls).toEqual(["alpha"]);
    expect(runtime.capabilities).toEqual({
      protocol: OMEGA_MANAGED_NESTED_RUNTIME_CAPABILITIES_PROTOCOL,
      maxConcurrentRuns: 1,
      scheduling: "bounded",
      activeAbortPolicy: "quarantine"
    });
    releaseFirst();
    await expect(Promise.all([alpha, beta])).resolves.toHaveLength(2);
    expect(calls).toEqual(["alpha", "beta"]);
    expect(maxActive).toBe(1);
  });

  it("preserves real parallel execution when the host proves capacity", async () => {
    const started = new Set<string>();
    let maxActive = 0;
    let active = 0;
    let releaseBoth: () => void = () => void 0;
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const runtime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 2,
      execute: async (input) => {
        started.add(input.agentId);
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (started.size === 2) releaseBoth();
        await bothStarted;
        active -= 1;
        return outputFor(input);
      }
    });

    await Promise.all([runtime.run(runInput("alpha")), runtime.run(runInput("beta"))]);

    expect(started).toEqual(new Set(["alpha", "beta"]));
    expect(maxActive).toBe(2);
  });

  it("removes a canceled queued run without dispatch or quarantine", async () => {
    const calls: string[] = [];
    let releaseAlpha: () => void = () => void 0;
    const alphaBlocked = new Promise<void>((resolve) => {
      releaseAlpha = resolve;
    });
    let alphaStarted: () => void = () => void 0;
    const started = new Promise<void>((resolve) => {
      alphaStarted = resolve;
    });
    const runtime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      execute: async (input) => {
        calls.push(input.agentId);
        if (input.agentId === "alpha") {
          alphaStarted();
          await alphaBlocked;
        }
        return outputFor(input);
      }
    });
    const queuedController = new AbortController();
    const alpha = runtime.run(runInput("alpha"));
    await started;
    const beta = runtime.run(runInput("beta", queuedController.signal));

    queuedController.abort(new Error("beta canceled while queued"));
    await expect(beta).rejects.toThrow("beta canceled while queued");
    expect(calls).toEqual(["alpha"]);

    releaseAlpha();
    await alpha;
    await expect(runtime.run(runInput("gamma"))).resolves.toMatchObject({ agentId: "gamma" });
    expect(calls).toEqual(["alpha", "gamma"]);
  });

  it("quarantines after an active abort and never dispatches or retries queued work", async () => {
    const calls: string[] = [];
    let chargedTokens = 0;
    let alphaStarted: () => void = () => void 0;
    const started = new Promise<void>((resolve) => {
      alphaStarted = resolve;
    });
    const runtime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      execute: async (input) => {
        calls.push(input.agentId);
        chargedTokens += 37;
        alphaStarted();
        return await new Promise<RunOutput>(() => {
          // Deliberately non-cooperative physical call. The scheduler must still settle logically.
        });
      }
    });
    const activeController = new AbortController();
    const alpha = runtime.run(runInput("alpha", activeController.signal));
    await started;
    const beta = runtime.run(runInput("beta"));

    activeController.abort(new Error("alpha member deadline"));

    await expect(alpha).rejects.toThrow("alpha member deadline");
    await expect(beta).rejects.toMatchObject({ code: "MANAGED_NESTED_RUNTIME_QUARANTINED" });
    await expect(runtime.run(runInput("gamma"))).rejects.toMatchObject({
      code: "MANAGED_NESTED_RUNTIME_QUARANTINED"
    });
    expect(calls).toEqual(["alpha"]);
    expect(chargedTokens).toBe(37);
  });

  it("recovers after an ordinary settled failure without retrying the failed run", async () => {
    const calls: string[] = [];
    const runtime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      execute: async (input) => {
        calls.push(input.agentId);
        if (input.agentId === "alpha") throw new Error("settled provider failure");
        return outputFor(input);
      }
    });

    const alpha = runtime.run(runInput("alpha"));
    const beta = runtime.run(runInput("beta"));

    await expect(alpha).rejects.toThrow("settled provider failure");
    await expect(beta).resolves.toMatchObject({ agentId: "beta" });
    expect(calls).toEqual(["alpha", "beta"]);
  });
});

describe("checkpointed managed nested runtime", () => {
  it("recovers an exact completed child receipt after restart without executing the child again", async () => {
    const journalPath = recoveryJournalPath();
    let executions = 0;
    const firstRuntime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 2,
      checkpointAuthority: checkpointAuthority(
        new FileOmegaDurableTaskJournalStore(journalPath)
      ),
      execute: async (input) => {
        executions += 1;
        return outputFor(input);
      }
    });

    const completed = await firstRuntime.run(runInput("alpha"));
    expect(executions).toBe(1);

    const reopenedStore = new FileOmegaDurableTaskJournalStore(journalPath);
    const restartedRuntime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 2,
      checkpointAuthority: checkpointAuthority(reopenedStore),
      execute: async () => {
        executions += 1;
        throw new Error("completed child must not execute after restart");
      }
    });

    await expect(restartedRuntime.run(runInput("alpha"))).resolves.toEqual(completed);
    expect(executions).toBe(1);
    await expect(reopenedStore.list({ status: "succeeded" })).resolves.toEqual([
      expect.objectContaining({
        taskId: "root-run-1",
        status: "succeeded",
        result: expect.objectContaining({
          protocol: OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL,
          tenantId: "tenant-1",
          runId: "root-run-1",
          taskId: "session-alpha",
          agentId: "alpha"
        })
      })
    ]);
  });

  it("fences replay by tenant, parent run, child task, and exact request identity", async () => {
    const store = new FileOmegaDurableTaskJournalStore(recoveryJournalPath());
    let executions = 0;
    const runtime = (
      tenantId: string,
      runId: string
    ) => createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      checkpointAuthority: checkpointAuthority(store, { tenantId, runId }),
      execute: async (input) => {
        executions += 1;
        return { ...outputFor(input), content: `execution-${executions}` };
      }
    });
    const original = runInput("alpha");

    await expect(runtime("tenant-a", "run-a").run(original)).resolves.toMatchObject({
      content: "execution-1"
    });
    await expect(runtime("tenant-a", "run-a").run(original)).resolves.toMatchObject({
      content: "execution-1"
    });
    await expect(runtime("tenant-b", "run-a").run(original)).resolves.toMatchObject({
      content: "execution-2"
    });
    await expect(runtime("tenant-a", "run-b").run(original)).resolves.toMatchObject({
      content: "execution-3"
    });
    await expect(runtime("tenant-a", "run-a").run({
      ...original,
      sessionId: "session-alpha-other-task"
    })).resolves.toMatchObject({ content: "execution-4" });
    await expect(runtime("tenant-a", "run-a").run({
      ...original,
      input: "A changed child request."
    })).resolves.toMatchObject({ content: "execution-5" });
    expect(executions).toBe(5);
  });

  it("fails closed on an unfinished claim unless checkpoint authority explicitly authorizes resume", async () => {
    const journalPath = recoveryJournalPath();
    const durableStore = new FileOmegaDurableTaskJournalStore(journalPath);
    const interruptingStore = interruptAfterFirstStartedSave(durableStore);
    let executions = 0;
    const interruptedRuntime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      checkpointAuthority: checkpointAuthority(interruptingStore),
      execute: async (input) => {
        executions += 1;
        return outputFor(input);
      }
    });

    await expect(interruptedRuntime.run(runInput("alpha"))).rejects.toMatchObject({
      code: "MANAGED_NESTED_RUNTIME_RECOVERY_BLOCKED"
    });
    expect(executions).toBe(0);

    const failClosedRuntime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      checkpointAuthority: checkpointAuthority(
        new FileOmegaDurableTaskJournalStore(journalPath)
      ),
      execute: async (input) => {
        executions += 1;
        return outputFor(input);
      }
    });
    await expect(failClosedRuntime.run(runInput("alpha"))).rejects.toMatchObject({
      code: "MANAGED_NESTED_RUNTIME_RECOVERY_BLOCKED"
    });
    expect(executions).toBe(0);

    const observedCheckpoints: unknown[] = [];
    const resumedRuntime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      checkpointAuthority: checkpointAuthority(
        new FileOmegaDurableTaskJournalStore(journalPath),
        {
          decideUnfinished: (_input, checkpoint) => {
            observedCheckpoints.push(checkpoint);
            return "resume";
          }
        }
      ),
      execute: async (input) => {
        executions += 1;
        return outputFor(input);
      }
    });

    await expect(resumedRuntime.run(runInput("alpha"))).resolves.toMatchObject({
      content: "done-alpha"
    });
    expect(executions).toBe(1);
    expect(observedCheckpoints).toEqual([{
      protocol: OMEGA_MANAGED_NESTED_RUN_RECEIPT_PROTOCOL,
      tenantId: "tenant-1",
      runId: "root-run-1",
      taskId: "session-alpha",
      agentId: "alpha",
      requestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      status: "started"
    }]);

    const replayOnlyRuntime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      checkpointAuthority: checkpointAuthority(
        new FileOmegaDurableTaskJournalStore(journalPath)
      ),
      execute: async () => {
        executions += 1;
        throw new Error("resumed completion must now replay");
      }
    });
    await expect(replayOnlyRuntime.run(runInput("alpha"))).resolves.toMatchObject({
      content: "done-alpha"
    });
    expect(executions).toBe(1);
  });

  it("preserves cancellation while a durable receipt lookup is in flight", async () => {
    const journalPath = recoveryJournalPath();
    const durableStore = new FileOmegaDurableTaskJournalStore(journalPath);
    const seedRuntime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      checkpointAuthority: checkpointAuthority(durableStore),
      execute: async (input) => outputFor(input)
    });
    await seedRuntime.run(runInput("alpha"));

    let lookupStarted: () => void = () => void 0;
    const started = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    let releaseLookup: () => void = () => void 0;
    const lookupBlocked = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let lookupFinished: () => void = () => void 0;
    const finished = new Promise<void>((resolve) => {
      lookupFinished = resolve;
    });
    const delayedStore: OmegaDurableTaskJournalStore = {
      save: (input) => durableStore.save(input),
      get: async (idempotencyKey) => {
        lookupStarted();
        await lookupBlocked;
        try {
          return await durableStore.get(idempotencyKey);
        } finally {
          lookupFinished();
        }
      },
      list: (filter) => durableStore.list(filter)
    };
    let executions = 0;
    const runtime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 1,
      checkpointAuthority: checkpointAuthority(delayedStore),
      execute: async (input) => {
        executions += 1;
        return outputFor(input);
      }
    });
    const controller = new AbortController();
    const pending = runtime.run(runInput("alpha", controller.signal));
    await started;

    controller.abort(new Error("parent canceled during recovery"));
    await expect(pending).rejects.toThrow("parent canceled during recovery");
    releaseLookup();
    await finished;
    await Promise.resolve();
    expect(executions).toBe(0);
  });

  it("coalesces duplicate recovery keys without widening physical execution", async () => {
    const store = new FileOmegaDurableTaskJournalStore(recoveryJournalPath());
    let executions = 0;
    let releaseExecution: () => void = () => void 0;
    const blocked = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    let executionStarted: () => void = () => void 0;
    const started = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    const runtime = createBoundedManagedNestedAgentRuntime({
      maxConcurrentRuns: 2,
      checkpointAuthority: checkpointAuthority(store),
      execute: async (input) => {
        executions += 1;
        executionStarted();
        await blocked;
        return outputFor(input);
      }
    });

    const first = runtime.run(runInput("alpha"));
    const duplicate = runtime.run(runInput("alpha"));
    await started;
    await Promise.resolve();
    expect(executions).toBe(1);
    releaseExecution();
    await expect(Promise.all([first, duplicate])).resolves.toEqual([
      expect.objectContaining({ content: "done-alpha" }),
      expect.objectContaining({ content: "done-alpha" })
    ]);
    expect(executions).toBe(1);
  });
});

function runInput(agentId: string, signal?: AbortSignal): ManagedNestedAgentRunInput {
  return {
    agentId,
    name: agentId,
    instructions: "Inspect only.",
    input: `Inspect ${agentId}.`,
    toolNames: [],
    sessionId: `session-${agentId}`,
    ...(signal !== undefined ? { signal } : {})
  };
}

function outputFor(input: ManagedNestedAgentRunInput): RunOutput {
  return {
    id: `run-${input.agentId}`,
    agentId: input.agentId,
    sessionId: input.sessionId,
    content: `done-${input.agentId}`,
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: `trace-${input.agentId}`
  };
}

function recoveryJournalPath(): string {
  const rootDir = mkdtempSync(path.join(tmpdir(), "omega-nested-recovery-"));
  cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
  return path.join(rootDir, "journal.json");
}

function checkpointAuthority(
  store: OmegaDurableTaskJournalStore,
  overrides: Partial<Omit<ManagedNestedRuntimeCheckpointAuthority, "store">> = {}
): ManagedNestedRuntimeCheckpointAuthority {
  return {
    store,
    tenantId: overrides.tenantId ?? "tenant-1",
    runId: overrides.runId ?? "root-run-1",
    ...(overrides.decideUnfinished !== undefined
      ? { decideUnfinished: overrides.decideUnfinished }
      : {})
  };
}

function interruptAfterFirstStartedSave(
  delegate: OmegaDurableTaskJournalStore
): OmegaDurableTaskJournalStore {
  let interrupted = false;
  return {
    save: async (input) => {
      const record = await delegate.save(input);
      if (!interrupted && input.status === "started") {
        interrupted = true;
        throw new Error("simulated parent interruption after durable child claim");
      }
      return record;
    },
    get: (idempotencyKey) => delegate.get(idempotencyKey),
    list: (filter) => delegate.list(filter)
  };
}
