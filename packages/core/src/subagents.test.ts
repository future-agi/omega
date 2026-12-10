import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  InMemorySubagentSessionStore,
  InMemoryTraceSink,
  LocalSandbox,
  OMEGA_SUBAGENT_SESSION_REPLAY_PROTOCOL,
  SubagentSupervisor,
  compareSubagentSessionReplays,
  createSubagentSessionReplay,
  createShellSubagentProfile,
  createSubagentSessionTools,
  createSubagentSpawnTool,
  subagentSessionReplayComparisonToJson,
  subagentSessionReplayToJson,
  toOpenTelemetryGenAISpans,
  type AgentSpec,
  type JsonObject,
  type LearningItem,
  type LearningSignal,
  type MemoryRecord,
  type SubagentRunResult,
  type SubagentSessionRecord,
  type ToolExecutionContext
} from "./index.js";
import { readStoreJson } from "../../../scripts/lib/store-text.mjs";

describe("CommandSubagentRunner", () => {
  it("runs a command-line subagent through the sandbox and records trace evidence", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-"));
    const trace = new InMemoryTraceSink();
    try {
      const runner = new CommandSubagentRunner();
      const result = await runner.run({
        task: "hello",
        profile: createShellSubagentProfile({
          id: "node_echo",
          name: "Node Echo",
          command: process.execPath,
          args: [
            "-e",
            "const chunks=[]; process.stdin.on('data', d => chunks.push(d)); process.stdin.on('end', () => process.stdout.write('seen:' + Buffer.concat(chunks).toString()));"
          ]
        }),
        sandbox: new LocalSandbox(root),
        trace,
        parent: {
          traceId: "trace_subagent_test",
          runId: "run_subagent_test",
          agentId: "agent_parent",
          sessionId: "session_parent"
        }
      });

      expect(result.status).toBe("succeeded");
      expect(result.stdout).toBe("seen:hello");
      expect(result.evidence.stdoutPreview).toBe("seen:hello");
      expect(trace.events.map((event) => event.kind)).toEqual([
        "agent.task.delegated",
        "subagent.started",
        "subagent.finished",
        "agent.task.completed",
        "agent.commitment.updated"
      ]);
      expect(trace.events.find((event) => event.kind === "agent.task.delegated")?.data.task).toMatchObject({
        from: { agentId: "agent_parent" },
        to: { id: "subagent:node_echo", kind: "subagent" },
        objective: "hello"
      });
      expect(trace.events.find((event) => event.kind === "agent.commitment.updated")?.data.commitment).toMatchObject({
        status: "fulfilled",
        from: { id: "subagent:node_echo" }
      });
      expect(toOpenTelemetryGenAISpans(trace.events).some((span) => span.name === "subagent.finished")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("marks timed-out child agents without throwing away evidence", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-timeout-"));
    try {
      const runner = new CommandSubagentRunner();
      const result = await runner.run({
        task: "wait",
        profile: createShellSubagentProfile({
          id: "node_wait",
          name: "Node Wait",
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 1000);"]
        }),
        sandbox: new LocalSandbox(root),
        timeoutMs: 50
      });

      expect(result.status).toBe("timed_out");
      expect(result.timedOut).toBe(true);
      expect(result.summary).toContain("timed out");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("records the effective sandbox timeout cap in subagent results", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-timeout-cap-"));
    try {
      const runner = new CommandSubagentRunner();
      const result = await runner.run({
        task: "wait",
        profile: createShellSubagentProfile({
          id: "node_capped_wait",
          name: "Node Capped Wait",
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 1000);"]
        }),
        sandbox: new LocalSandbox({
          mode: "local",
          root,
          timeoutMs: 50,
          commandAllowlist: [path.basename(process.execPath)]
        }),
        timeoutMs: 1000
      });

      expect(result.status).toBe("timed_out");
      expect(result.timeoutMs).toBe(50);
      expect(result.summary).toContain("50ms");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("supervises cancellable sessions and preserves resumed result evidence", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-session-"));
    const trace = new InMemoryTraceSink();
    try {
      const store = new InMemorySubagentSessionStore();
      const supervisor = new SubagentSupervisor({ store });
      const session = await supervisor.start({
        task: "wait until cancelled",
        profile: createShellSubagentProfile({
          id: "node_supervised_wait",
          name: "Node Supervised Wait",
          command: process.execPath,
          args: ["-e", "process.stdout.write('started'); setTimeout(() => {}, 5000);"],
          memoryScope: {
            namespace: "research",
            sharedBlockIds: ["mem_shared"],
            tags: ["delegated"]
          }
        }),
        sandbox: new LocalSandbox(root),
        trace,
        parent: {
          traceId: "trace_subagent_session",
          runId: "run_subagent_session",
          agentId: "agent_parent"
        },
        timeoutMs: 5_000
      });

      expect(session.status).toBe("running");
      expect(session.memoryScope).toMatchObject({ namespace: "research" });

      // Wait comfortably past node's cold-start (~100-150ms) so the child reliably writes 'started' BEFORE we
      // cancel — otherwise the process is killed before it emits and stdout is empty (a timing flake under load).
      await delay(600);
      const cancelling = await supervisor.cancel(session.id, "operator stopped stale work");
      expect(cancelling.status).toBe("cancel_requested");
      expect(cancelling.cancelReason).toBe("operator stopped stale work");

      const finished = await supervisor.wait(session.id);
      expect(finished.status).toBe("cancelled");
      expect(finished.result?.cancelled).toBe(true);
      expect(finished.result?.status).toBe("cancelled");
      expect(finished.result?.stdout).toContain("started");

      const resumed = await supervisor.get(session.id);
      expect(resumed?.result?.summary).toContain("cancelled");
      expect((await supervisor.list()).map((item) => item.id)).toContain(session.id);
      expect(trace.events.map((event) => event.kind)).toContain("subagent.cancelled");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cancels sessions requested immediately after start without losing the abort handle", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-immediate-cancel-"));
    try {
      const supervisor = new SubagentSupervisor();
      const session = await supervisor.start({
        task: "cancel immediately",
        profile: createShellSubagentProfile({
          id: "node_immediate_wait",
          name: "Node Immediate Wait",
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 5000);"]
        }),
        sandbox: new LocalSandbox(root),
        timeoutMs: 5_000
      });

      await supervisor.cancel(session.id, "immediate stop");
      const finished = await supervisor.wait(session.id);

      expect(finished.status).toBe("cancelled");
      expect(finished.result?.cancelled).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("records trace evidence when background session persistence fails", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-session-persist-failure-"));
    const trace = new InMemoryTraceSink();
    class FailingUpdateStore extends InMemorySubagentSessionStore {
      async update(
        _id: string,
        _updater: (record: SubagentSessionRecord) => SubagentSessionRecord
      ): Promise<SubagentSessionRecord | undefined> {
        throw new Error("store update failed");
      }
    }

    try {
      const supervisor = new SubagentSupervisor({ store: new FailingUpdateStore() });
      const session = await supervisor.start({
        task: "finish with failed persistence",
        profile: createShellSubagentProfile({
          id: "node_persist_failure",
          name: "Node Persist Failure",
          command: process.execPath,
          args: ["-e", "process.stdout.write('done');"]
        }),
        sandbox: new LocalSandbox(root),
        trace,
        parent: {
          traceId: "trace_subagent_persist_failure",
          runId: "run_subagent_persist_failure"
        }
      });

      await expect(supervisor.wait(session.id)).rejects.toThrow("store update failed");
      await delay(0);
      expect(trace.events.some((event) => event.kind === "subagent.session_persist_failed")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("marks stale non-terminal sessions failed when a supervisor resumes the store", async () => {
    const store = new InMemorySubagentSessionStore();
    await store.save({
      id: "subagent_session_stale",
      task: "old task",
      profileId: "old_profile",
      profileName: "Old Profile",
      runtime: "shell",
      status: "running",
      createdAt: "2026-05-27T00:00:00.000Z",
      updatedAt: "2026-05-27T00:00:00.000Z",
      budget: { maxDurationMs: 1000 }
    });
    const supervisor = new SubagentSupervisor({ store });

    const swept = await supervisor.sweepStaleSessions();
    const stale = await supervisor.get("subagent_session_stale");

    expect(swept).toHaveLength(1);
    expect(stale?.status).toBe("failed");
    expect(stale?.error).toContain("restarted");
  });

  it("persists completed sessions to a reloadable file store", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-file-store-"));
    const storePath = path.join(root, "subagent-sessions.json");
    try {
      const supervisor = new SubagentSupervisor({ store: new FileSubagentSessionStore(storePath) });
      const session = await supervisor.start({
        task: "persist me",
        profile: createShellSubagentProfile({
          id: "node_persist",
          name: "Node Persist",
          command: process.execPath,
          args: ["-e", "process.stdout.write('persisted');"]
        }),
        sandbox: new LocalSandbox(root),
        timeoutMs: 5_000,
        metadata: { source: "file-store-test" }
      });
      const finished = await supervisor.wait(session.id);
      expect(finished.status).toBe("succeeded");

      const reloadedStore = new FileSubagentSessionStore(storePath);
      const reloaded = await reloadedStore.get(session.id);
      const payload = await readStoreJson(storePath) as { readonly version?: number; readonly sessions?: unknown[] };

      expect(payload.version).toBe(1);
      expect(payload.sessions).toHaveLength(1);
      expect(reloaded?.supervisorId).toBeDefined();
      expect(reloaded?.result?.stdout).toBe("persisted");
      expect(reloaded?.metadata).toMatchObject({
        source: "file-store-test",
        subagentSessionId: session.id
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("updates completed session budget to the effective sandbox timeout cap", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-session-timeout-cap-"));
    try {
      const supervisor = new SubagentSupervisor();
      const session = await supervisor.start({
        task: "wait past sandbox cap",
        profile: createShellSubagentProfile({
          id: "node_session_capped_wait",
          name: "Node Session Capped Wait",
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 1000);"]
        }),
        sandbox: new LocalSandbox({
          mode: "local",
          root,
          timeoutMs: 50,
          commandAllowlist: [path.basename(process.execPath)]
        }),
        timeoutMs: 1000
      });
      const finished = await supervisor.wait(session.id);

      expect(finished.status).toBe("timed_out");
      expect(finished.budget.maxDurationMs).toBe(50);
      expect(finished.result?.timeoutMs).toBe(50);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("builds bounded replay artifacts for delegated work memory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-replay-"));
    try {
      const supervisor = new SubagentSupervisor();
      const session = await supervisor.start({
        task: "produce replay evidence",
        profile: createShellSubagentProfile({
          id: "node_replay",
          name: "Node Replay",
          command: process.execPath,
          args: ["-e", "process.stdout.write('abcdefghijklmnopqrstuvwxyz');"]
        }),
        sandbox: new LocalSandbox(root),
        parent: {
          traceId: "trace_subagent_replay",
          runId: "run_subagent_replay",
          agentId: "agent_parent",
          sessionId: "session_parent",
          workflowRunId: "workflow_run_parent",
          workflowNodeId: "delegate_node"
        },
        timeoutMs: 2_000,
        metadata: {
          subagentBudget: {
            maxDurationMs: 2_000,
            constraints: [
              { source: "payload.timeoutMs", maxDurationMs: 3_000 },
              { source: "context.workflowBudget.maxDurationMs", maxDurationMs: 2_000 }
            ]
          }
        }
      });
      const finished = await supervisor.wait(session.id);
      const replay = createSubagentSessionReplay(finished, {
        generatedAt: "2026-05-27T00:00:05.000Z",
        previewChars: 8
      });
      const json = subagentSessionReplayToJson(replay);

      expect(replay.protocol).toBe(OMEGA_SUBAGENT_SESSION_REPLAY_PROTOCOL);
      expect(replay.parent).toMatchObject({ workflowRunId: "workflow_run_parent", workflowNodeId: "delegate_node" });
      expect(replay.timeline.map((event) => event.kind)).toEqual(["created", "started", "transcript_captured", "finished"]);
      expect(replay.transcript).toMatchObject({
        available: true,
        stdoutPreview: "abcdefgh...",
        stdoutBytes: 26,
        truncated: true,
        complete: true
      });
      expect(replay.budget.constraints.map((constraint) => constraint.source)).toEqual([
        "payload.timeoutMs",
        "context.workflowBudget.maxDurationMs"
      ]);
      expect(replay.findings.map((finding) => finding.code)).toContain("transcript_truncated");
      expect(JSON.stringify(json)).not.toContain("abcdefghijklmnopqrstuvwxyz");
      expect(json).toMatchObject({
        protocol: OMEGA_SUBAGENT_SESSION_REPLAY_PROTOCOL,
        sessionId: finished.id,
        transcript: { stdoutPreview: "abcdefgh..." }
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("compares delegated-work replay attempts for regression and improvement signals", () => {
    const baseline = createSubagentSessionReplay(subagentReplayRecord({
      id: "session_baseline",
      status: "succeeded",
      durationMs: 1000,
      stdout: "safe output",
      parent: {
        traceId: "trace_parent",
        runId: "run_parent",
        agentId: "agent_parent"
      }
    }), {
      generatedAt: "2026-05-27T00:00:05.000Z",
      previewChars: 100
    });
    const candidate = createSubagentSessionReplay(subagentReplayRecord({
      id: "session_candidate",
      status: "failed",
      durationMs: 1600,
      stdout: "safe output plus much more repeated context",
      stderr: "missing verification",
      parent: undefined,
      summary: "Subagent failed after losing verification evidence."
    }), {
      generatedAt: "2026-05-27T00:02:05.000Z",
      previewChars: 12
    });

    const comparison = compareSubagentSessionReplays(baseline, candidate, {
      generatedAt: "2026-05-27T00:03:00.000Z",
      maxDurationRegressionMs: 250,
      maxTranscriptByteGrowth: 10
    });
    const json = subagentSessionReplayComparisonToJson(comparison);

    expect(comparison.protocol).toBe("omega-subagent-session-replay-comparison/v0");
    expect(comparison.passed).toBe(false);
    expect(comparison.regressed).toBe(true);
    expect(comparison.metrics.durationDeltaMs).toBe(600);
    expect(comparison.changes.map((change) => change.code)).toEqual(expect.arrayContaining([
      "status_changed",
      "parent_lineage_lost",
      "duration_regressed",
      "transcript_growth",
      "critical_findings_increased"
    ]));
    expect(comparison.changes.find((change) => change.code === "status_changed")).toMatchObject({
      severity: "critical",
      baseline: "succeeded",
      candidate: "failed"
    });
    expect(json).toMatchObject({
      protocol: "omega-subagent-session-replay-comparison/v0",
      baseline: { sessionId: "session_baseline" },
      candidate: { sessionId: "session_candidate" },
      passed: false
    });
  });

  it("sweeps stale sessions from a persisted store after restart", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-file-sweep-"));
    const storePath = path.join(root, "subagent-sessions.json");
    try {
      const store = new FileSubagentSessionStore(storePath);
      await store.save({
        id: "subagent_session_file_stale",
        task: "old persisted task",
        profileId: "persisted_profile",
        profileName: "Persisted Profile",
        runtime: "shell",
        status: "cancel_requested",
        createdAt: "2026-05-27T00:00:00.000Z",
        updatedAt: "2026-05-27T00:00:01.000Z",
        cancelRequestedAt: "2026-05-27T00:00:01.000Z",
        cancelReason: "operator stop",
        budget: { maxDurationMs: 1000 }
      });

      const restarted = new SubagentSupervisor({ store: new FileSubagentSessionStore(storePath) });
      const beforeSweep = await restarted.get("subagent_session_file_stale");
      const swept = await restarted.sweepStaleSessions();
      const stale = await restarted.get("subagent_session_file_stale");

      expect(beforeSweep?.status).toBe("cancel_requested");
      expect(swept).toHaveLength(1);
      expect(stale?.status).toBe("failed");
      expect(stale?.error).toContain("restarted");
      expect((await new FileSubagentSessionStore(storePath).get("subagent_session_file_stale"))?.status).toBe("failed");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not sweep sessions owned by another supervisor", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-file-owner-"));
    const storePath = path.join(root, "subagent-sessions.json");
    let sibling: SubagentSupervisor | undefined;
    let owner: SubagentSupervisor | undefined;
    try {
      const store = new FileSubagentSessionStore(storePath);
      await store.save({
        id: "subagent_session_owned_elsewhere",
        supervisorId: "supervisor-a",
        task: "active elsewhere",
        profileId: "owned_profile",
        profileName: "Owned Profile",
        runtime: "shell",
        status: "running",
        createdAt: "2026-05-27T00:00:00.000Z",
        updatedAt: "2026-05-27T00:00:00.000Z",
        budget: { maxDurationMs: 1000 }
      });

      sibling = new SubagentSupervisor({
        store: new FileSubagentSessionStore(storePath),
        supervisorId: "supervisor-b"
      });
      expect(await sibling.sweepStaleSessions()).toHaveLength(0);
      expect((await store.get("subagent_session_owned_elsewhere"))?.status).toBe("running");

      owner = new SubagentSupervisor({
        store: new FileSubagentSessionStore(storePath),
        supervisorId: "supervisor-a"
      });
      expect(await owner.sweepStaleSessions()).toHaveLength(1);
      expect((await store.get("subagent_session_owned_elsewhere"))?.status).toBe("failed");
    } finally {
      sibling?.dispose();
      owner?.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects duplicate active supervisor ids in one process", () => {
    const supervisor = new SubagentSupervisor({ supervisorId: "supervisor-duplicate-test" });
    try {
      expect(() => new SubagentSupervisor({ supervisorId: "supervisor-duplicate-test" })).toThrow("already active");
    } finally {
      supervisor.dispose();
    }
  });

  it("serializes concurrent file-store saves without losing sessions", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-file-concurrent-"));
    const storePath = path.join(root, "subagent-sessions.json");
    try {
      const records: SubagentSessionRecord[] = Array.from({ length: 8 }, (_, index) => ({
        id: `subagent_session_concurrent_${index}`,
        task: `concurrent task ${index}`,
        profileId: "concurrent_profile",
        profileName: "Concurrent Profile",
        runtime: "shell",
        status: "running",
        createdAt: `2026-05-27T00:00:0${index}.000Z`,
        updatedAt: `2026-05-27T00:00:0${index}.000Z`,
        budget: { maxDurationMs: 1000 },
        metadata: { index }
      }));

      await Promise.all(records.map((record) => new FileSubagentSessionStore(storePath).save(record)));

      const saved = await new FileSubagentSessionStore(storePath).list();
      expect(saved.map((record) => record.id).sort()).toEqual(records.map((record) => record.id).sort());
      expect((await readStoreJson(storePath)).sessions).toHaveLength(records.length);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("recovers stale file-store locks from dead owner processes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-file-stale-lock-"));
    const storePath = path.join(root, "subagent-sessions.json");
    const lockPath = `${path.resolve(storePath)}.lock`;
    try {
      await mkdir(lockPath);
      await writeFile(path.join(lockPath, "owner.json"), JSON.stringify({ pid: 2147483647 }), "utf8");

      const store = new FileSubagentSessionStore(storePath);
      await store.save({
        id: "subagent_session_after_stale_lock",
        task: "stale lock recovery",
        profileId: "lock_profile",
        profileName: "Lock Profile",
        runtime: "shell",
        status: "running",
        createdAt: "2026-05-27T00:00:00.000Z",
        updatedAt: "2026-05-27T00:00:00.000Z",
        budget: { maxDurationMs: 1000 }
      });

      expect((await store.list()).map((record) => record.id)).toEqual(["subagent_session_after_stale_lock"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("applies file-store record updates atomically without dropping cancel metadata", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-file-update-"));
    const storePath = path.join(root, "subagent-sessions.json");
    try {
      const store = new FileSubagentSessionStore(storePath);
      await store.save({
        id: "subagent_session_atomic_update",
        supervisorId: "supervisor-atomic",
        task: "atomic update",
        profileId: "atomic_profile",
        profileName: "Atomic Profile",
        runtime: "shell",
        status: "running",
        createdAt: "2026-05-27T00:00:00.000Z",
        updatedAt: "2026-05-27T00:00:00.000Z",
        budget: { maxDurationMs: 1000 }
      });
      await store.update("subagent_session_atomic_update", (current) => ({
        ...current,
        status: "cancel_requested",
        updatedAt: "2026-05-27T00:00:01.000Z",
        cancelRequestedAt: "2026-05-27T00:00:01.000Z",
        cancelReason: "operator stop"
      }));
      await store.update("subagent_session_atomic_update", (current) => ({
        ...current,
        status: "cancelled",
        updatedAt: "2026-05-27T00:00:02.000Z",
        endedAt: "2026-05-27T00:00:02.000Z",
        result: atomicSubagentResult
      }));

      const saved = await store.get("subagent_session_atomic_update");
      expect(saved?.status).toBe("cancelled");
      expect(saved?.cancelReason).toBe("operator stop");
      expect(saved?.result?.stdout).toBe("done");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails loudly on malformed persisted session records", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-file-invalid-"));
    const storePath = path.join(root, "subagent-sessions.json");
    try {
      await writeFile(storePath, JSON.stringify({ version: 1, sessions: [{ id: "bad" }] }), "utf8");

      await expect(new FileSubagentSessionStore(storePath).list()).rejects.toThrow("Invalid subagent session record");
      expect(JSON.parse(await readFile(storePath, "utf8")).sessions).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("can quarantine malformed records and preserve valid file-store sessions", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-file-quarantine-"));
    const storePath = path.join(root, "subagent-sessions.json");
    const quarantinePath = path.join(root, "subagent-sessions.invalid.json");
    try {
      await writeFile(storePath, JSON.stringify({
        version: 1,
        sessions: [
          {
            id: "subagent_session_valid_after_repair",
            task: "valid task",
            profileId: "repair_profile",
            profileName: "Repair Profile",
            runtime: "shell",
            status: "running",
            createdAt: "2026-05-27T00:00:00.000Z",
            updatedAt: "2026-05-27T00:00:00.000Z",
            budget: { maxDurationMs: 1000 }
          },
          { id: "bad" }
        ]
      }), "utf8");

      const store = new FileSubagentSessionStore(storePath);
      const repair = await store.quarantineMalformedRecords(quarantinePath);

      expect(repair.validRecords).toHaveLength(1);
      expect(repair.malformedRecords).toHaveLength(1);
      expect((await store.list()).map((record) => record.id)).toEqual(["subagent_session_valid_after_repair"]);
      expect((await readStoreJson(quarantinePath)).malformedRecords).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("subagent tools", () => {
  it("exposes a governed spawn tool over the active sandbox", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-tool-"));
    try {
      const profile = createShellSubagentProfile({
        id: "node_tool",
        name: "Node Tool",
        command: process.execPath,
        args: [
          "-e",
          "const chunks=[]; process.stdin.on('data', d => chunks.push(d)); process.stdin.on('end', () => process.stdout.write('tool:' + Buffer.concat(chunks).toString()));"
        ]
      });
      const tool = createSubagentSpawnTool({ profiles: [profile], approval: { mode: "never" } });
      const output = (await tool.execute(
        {
          profileId: "node_tool",
          task: "delegate"
        },
        toolContext(new LocalSandbox(root))
      )) as JsonObject;

      expect(output.status).toBe("succeeded");
      expect(output.stdout).toBe("tool:delegate");
      expect(output.evidence).toMatchObject({ stdoutPreview: "tool:delegate" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exposes supervised session start, status, and cancel tools", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-session-tools-"));
    try {
      const supervisor = new SubagentSupervisor();
      const profile = createShellSubagentProfile({
        id: "node_session_tool",
        name: "Node Session Tool",
        command: process.execPath,
        args: ["-e", "process.stdout.write('tool-session'); setTimeout(() => {}, 5000);"]
      });
      const [startTool, statusTool, replayTool, cancelTool] = createSubagentSessionTools({
        supervisor,
        profiles: [profile],
        approval: { mode: "never" }
      });
      const context = toolContext(new LocalSandbox(root));
      const started = (await startTool!.execute(
        {
          profileId: "node_session_tool",
          task: "run supervised tool"
        },
        context
      )) as JsonObject;

      expect(started.status).toBe("running");
      const sessionId = String(started.id);
      const loaded = (await statusTool!.execute({ sessionId }, context)) as JsonObject;
      expect(loaded.id).toBe(sessionId);
      const replay = (await replayTool!.execute({ sessionId }, context)) as JsonObject;
      expect(replay.protocol).toBe(OMEGA_SUBAGENT_SESSION_REPLAY_PROTOCOL);
      expect(replay.sessionId).toBe(sessionId);

      // Wait past node's cold-start (~100-150ms) so the child writes 'tool-session' before cancel (see above).
      await delay(600);
      const cancelling = (await cancelTool!.execute({ sessionId, reason: "test cleanup" }, context)) as JsonObject;
      expect(cancelling.status).toBe("cancel_requested");

      const finished = await supervisor.wait(sessionId);
      expect(finished.status).toBe("cancelled");
      expect(finished.result?.stdout).toContain("tool-session");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not let profile callers override governed command argv", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-subagent-profile-guard-"));
    try {
      const profile = createShellSubagentProfile({
        id: "node_guarded",
        name: "Node Guarded",
        command: process.execPath,
        args: ["-e", "process.stdout.write('safe');"]
      });
      const tool = createSubagentSpawnTool({ profiles: [profile], approval: { mode: "never" } });

      await expect(tool.execute(
        {
          profileId: "node_guarded",
          task: "try override",
          command: process.execPath,
          args: ["-e", "process.stdout.write('unsafe');"]
        },
        toolContext(new LocalSandbox(root))
      )).rejects.toThrow("does not allow command or args overrides");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function toolContext(sandbox: LocalSandbox): ToolExecutionContext {
  return {
    runId: "run_tool_context",
    traceId: "trace_tool_context",
    agent: agent,
    sessionId: "session_tool_context",
    sandbox,
    remember: async (record) =>
      ({
        id: "memory_tool_context",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...record
      }) as MemoryRecord,
    learn: async (_signal: LearningSignal): Promise<LearningItem | undefined> => undefined
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function subagentReplayRecord(options: {
  readonly id: string;
  readonly status: SubagentRunResult["status"];
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr?: string;
  readonly parent?: SubagentSessionRecord["parent"];
  readonly summary?: string;
}): SubagentSessionRecord {
  const endedAt = new Date(Date.parse("2026-05-27T00:00:00.000Z") + options.durationMs).toISOString();
  return {
    id: options.id,
    task: "compare delegated work",
    profileId: "reviewer",
    profileName: "Reviewer",
    runtime: "review-agent",
    status: options.status,
    createdAt: "2026-05-27T00:00:00.000Z",
    updatedAt: endedAt,
    startedAt: "2026-05-27T00:00:00.000Z",
    endedAt,
    ...(options.parent !== undefined ? { parent: options.parent } : {}),
    budget: {
      maxDurationMs: 1200
    },
    result: {
      id: `run_${options.id}`,
      profileId: "reviewer",
      profileName: "Reviewer",
      runtime: "review-agent",
      status: options.status,
      command: process.execPath,
      args: ["-e", "process.stdout.write('done');"],
      cwd: ".",
      startedAt: "2026-05-27T00:00:00.000Z",
      endedAt,
      durationMs: options.durationMs,
      exitCode: options.status === "succeeded" ? 0 : 1,
      stdout: options.stdout,
      stderr: options.stderr ?? "",
      timedOut: options.status === "timed_out",
      cancelled: options.status === "cancelled",
      timeoutMs: 1200,
      summary: options.summary ?? `Subagent ${options.status}.`,
      evidence: {
        commandLine: [process.execPath, "-e", "process.stdout.write('done');"],
        sandboxMode: "local",
        taskPreview: "compare delegated work",
        stdoutPreview: options.stdout,
        stderrPreview: options.stderr ?? "",
        stdoutBytes: Buffer.byteLength(options.stdout),
        stderrBytes: Buffer.byteLength(options.stderr ?? "")
      }
    }
  };
}

const atomicSubagentResult: SubagentRunResult = {
  id: "subagent_atomic_result",
  profileId: "atomic_profile",
  profileName: "Atomic Profile",
  runtime: "shell",
  status: "cancelled",
  command: process.execPath,
  args: ["-e", "process.stdout.write('done');"],
  cwd: ".",
  startedAt: "2026-05-27T00:00:00.000Z",
  endedAt: "2026-05-27T00:00:02.000Z",
  durationMs: 2000,
  exitCode: 130,
  stdout: "done",
  stderr: "",
  timedOut: false,
  cancelled: true,
  timeoutMs: 1000,
  summary: "Subagent Atomic Profile was cancelled.",
  evidence: {
    commandLine: [process.execPath, "-e", "process.stdout.write('done');"],
    sandboxMode: "local",
    taskPreview: "atomic update",
    stdoutPreview: "done",
    stderrPreview: "",
    stdoutBytes: 4,
    stderrBytes: 0
  }
};

const agent: AgentSpec = {
  id: "agent_subagent_tool",
  name: "Subagent Tool Test",
  instructions: "Delegate safely.",
  model: "test",
  sandbox: { mode: "local" }
};
