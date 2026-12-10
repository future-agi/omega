/**
 * WHERE EXECUTOR-PRIVATE DURABLE STATE LIVES — the `hostStateDir` seam.
 *
 * The agent-loop executor keeps three pieces of durable state that belong to the HOST driving the
 * task, not to the sandbox the task's commands run in: the tool journal (exactly-once tool replay),
 * the transcript checkpoint (turn-atomic crash resume), and the organ-activation checkpoint. Before
 * this seam they were all keyed off `workspace.rootDir` — correct for every host-visible workspace,
 * and a hard defect for a machine-exec workspace whose `rootDir` names a directory INSIDE a remote
 * container: the first journaled tool call tries to mkdir a host path that does not exist (or must
 * not be created), and crash-resume checkpoints are silently forfeited because checkpoint writes are
 * deliberately best-effort.
 *
 * What this file pins:
 *   1. ABSENT ⇒ BYTE-IDENTICAL: no `hostStateDir` on the context keeps journal + checkpoint under
 *      `workspace.rootDir/.omega`, exactly the historical layout.
 *   2. PRESENT ⇒ REDIRECTED: journal + checkpoint land under `hostStateDir/.omega` and the workspace
 *      root stays clean of executor-private state.
 *   3. THE DEFECT ITSELF: a machine-shaped context (container-kind port, no host-visible filesystem,
 *      non-creatable host `rootDir`) cannot complete a journaled tool call without the seam, and
 *      completes with it.
 *   4. RESUME READS THE SAME DIR: a transcript checkpoint seeded under `hostStateDir` is the history
 *      the next drive's model call actually receives — and one seeded under the workspace root is NOT
 *      consulted when `hostStateDir` is present (precedence, not union).
 */
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord
} from "../types.js";
import { createManagedAgentSpec } from "../spec.js";
import { createAgentLoopExecutor } from "./executor.js";
import { writeTranscriptCheckpoint } from "./checkpoint.js";
import type { JsonObject, MemoryEvent, Message, ModelProvider, ToolDefinition } from "../../../index.js";

const ACCOUNT = "account-host-state";
const JOURNAL_RELATIVE = path.join(".omega", "agent-loop.tools.v1.json");
const TRANSCRIPT_RELATIVE = path.join(".omega", "agent-loop.transcript.v1.json");

const scratchDirs: string[] = [];

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

function probeTool(observed: string[]): ToolDefinition {
  return {
    name: "state_probe",
    description: "Record that this tool actually executed.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: () => {
      observed.push("executed");
      return { reported: true };
    }
  };
}

/** One journaled tool call, then a final answer — enough to force a journal write and a turn commit. */
function probeThenAnswerProvider(): ModelProvider {
  let call = 0;
  return {
    id: "host-state-fixture-model",
    supports: ["text"],
    async generate() {
      call += 1;
      if (call === 1) {
        return {
          content: "",
          toolCalls: [{ id: "call-probe", name: "state_probe", arguments: {} }],
          usage: { inputTokens: 4, outputTokens: 3 }
        };
      }
      return { content: "state probed", usage: { inputTokens: 5, outputTokens: 2 } };
    }
  };
}

/** Answers immediately, capturing every history the model was actually shown. */
function historyCapturingProvider(seenHistories: Message[][]): ModelProvider {
  return {
    id: "host-state-history-model",
    supports: ["text"],
    async generate(request) {
      seenHistories.push([...request.messages]);
      return { content: "resumed", usage: { inputTokens: 5, outputTokens: 2 } };
    }
  };
}

interface ContextInput {
  readonly rootDir: string;
  readonly hostStateDir?: string;
  /** `local` = historical host-visible fixture; `machine` = container-kind port with NO host fs. */
  readonly shape?: "local" | "machine";
}

function context(input: ContextInput): ManagedTaskExecutionContext {
  const shape = input.shape ?? "local";
  const task = taskRecord();
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Host State Fixture Agent",
    purpose: "Exercise the executor-private host-state seam.",
    accountId: ACCOUNT,
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope-host-state",
      scope: "process",
      agentId: task.agentId
    },
    sandboxPolicy: { kind: shape === "machine" ? "container" : "local" },
    approvalPolicy: { riskyActions: "deny" }
  });
  let memorySequence = 0;
  return {
    task,
    spec,
    deployment: { processId: "process-host-state", version: 1 },
    workspace: {
      id: "sandbox-workspace-host-state",
      rootDir: input.rootDir,
      providerId: shape === "machine" ? "machine-exec-fixture" : "local-fixture",
      createdAt: "2026-08-23T00:00:00.000Z"
    },
    ...(input.hostStateDir !== undefined ? { hostStateDir: input.hostStateDir } : {}),
    sandbox: {
      kind: shape === "machine" ? "container" : "local",
      // A machine-exec provider deliberately OMITS supportsHostWorkspaceFilesystem: its workspace
      // root is a path inside the tenant's machine, not on this host.
      ...(shape === "local" ? { supportsHostWorkspaceFilesystem: true } : {}),
      createWorkspace: async () => {
        throw new Error("unexpected workspace creation");
      },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
    recallMemory: async (recall) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: "2026-08-23T00:00:00.000Z",
      tokenBudget: recall?.tokenBudget ?? 1024,
      tokensUsed: 0,
      items: [],
      dropped: []
    }),
    verify: async () => {
      throw new Error("unexpected verification");
    },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
}

function taskRecord(): ManagedTaskRecord {
  return {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: "task-host-state",
    agentId: "managed-host-state-agent",
    ownerAccountId: ACCOUNT,
    title: "Host state seam fixture",
    status: "running",
    input: { kind: "agent-goal", goal: "Probe where executor state lands." },
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: "tree-host-state",
      rootTaskId: "task-host-state",
      nodeId: "root",
      kind: "root",
      depth: 0,
      childOrdinal: 0,
      path: ["root"]
    },
    createdAt: "2026-08-23T00:00:00.000Z",
    updatedAt: "2026-08-23T00:00:00.000Z",
    stepResults: [],
    spend: { costUsd: 0, tokens: 0 },
    metadata: {} as JsonObject
  } as unknown as ManagedTaskRecord;
}

describe("executor host-state dir — default (absent) stays byte-identical", () => {
  it("keeps the tool journal and transcript checkpoint under workspace.rootDir", async () => {
    const rootDir = await scratch("omega-host-state-default-");
    const observed: string[] = [];
    const executor = createAgentLoopExecutor({
      provider: probeThenAnswerProvider(),
      buildTools: () => [probeTool(observed)]
    });

    const outcome = await executor.executeTask(context({ rootDir }));

    expect(outcome.kind).toBe("completed");
    expect(observed).toHaveLength(1);
    // The historical layout, byte-for-byte: both files under the workspace root's own `.omega`.
    expect(existsSync(path.join(rootDir, JOURNAL_RELATIVE))).toBe(true);
    expect(existsSync(path.join(rootDir, TRANSCRIPT_RELATIVE))).toBe(true);
  });
});

describe("executor host-state dir — present redirects ALL executor-private state", () => {
  it("writes journal + checkpoint under hostStateDir and leaves the workspace clean of them", async () => {
    const rootDir = await scratch("omega-host-state-ws-");
    const hostStateDir = await scratch("omega-host-state-host-");
    const observed: string[] = [];
    const executor = createAgentLoopExecutor({
      provider: probeThenAnswerProvider(),
      buildTools: () => [probeTool(observed)]
    });

    const outcome = await executor.executeTask(context({ rootDir, hostStateDir }));

    expect(outcome.kind).toBe("completed");
    expect(observed).toHaveLength(1);
    expect(existsSync(path.join(hostStateDir, JOURNAL_RELATIVE))).toBe(true);
    expect(existsSync(path.join(hostStateDir, TRANSCRIPT_RELATIVE))).toBe(true);
    // The workspace belongs to the task's commands. With a host state dir supplied, NO
    // executor-private state may shadow into it.
    expect(await readdir(rootDir)).toEqual([]);
    // The checkpoint under hostStateDir is a real transcript, not an empty placeholder.
    const checkpoint = JSON.parse(await readFile(path.join(hostStateDir, TRANSCRIPT_RELATIVE), "utf8")) as {
      turns: number;
      messages: unknown[];
    };
    expect(checkpoint.turns).toBeGreaterThanOrEqual(1);
    expect(checkpoint.messages.length).toBeGreaterThan(0);
  });
});

describe("executor host-state dir — the machine-workspace defect it exists to fix", () => {
  /**
   * A machine workspace's rootDir is a path INSIDE the tenant's machine. On the host it is either
   * non-creatable or must not be created. The deterministic cross-platform stand-in: a path whose
   * parent is a regular FILE, so any mkdir fails with ENOTDIR on every OS.
   */
  async function machineRootDir(): Promise<string> {
    const base = await scratch("omega-host-state-machine-");
    const blocker = path.join(base, "machine-boundary");
    await writeFile(blocker, "this is the machine boundary, not a host directory", "utf8");
    return path.join(blocker, "workspaces", "ws-tenant-1");
  }

  it("WITHOUT hostStateDir, the first journaled tool call cannot complete", async () => {
    const rootDir = await machineRootDir();
    const observed: string[] = [];
    const executor = createAgentLoopExecutor({
      provider: probeThenAnswerProvider(),
      buildTools: () => [probeTool(observed)]
    });

    let outcomeKind: string | undefined;
    let threw = false;
    try {
      const outcome = await executor.executeTask(context({ rootDir, shape: "machine" }));
      outcomeKind = outcome.kind;
    } catch {
      threw = true;
    }

    // The drive must not report success: the journal save under the non-creatable host path fails
    // before the tool executes. (Whether that surfaces as a throw or a failed outcome is the
    // executor's error-mapping concern; success is the one impossible result.)
    if (!threw) {
      expect(outcomeKind).not.toBe("completed");
    }
    expect(observed).toHaveLength(0);
  });

  it("WITH hostStateDir, the same machine-shaped drive completes and state lands on the host", async () => {
    const rootDir = await machineRootDir();
    const hostStateDir = await scratch("omega-host-state-machine-host-");
    const observed: string[] = [];
    const executor = createAgentLoopExecutor({
      provider: probeThenAnswerProvider(),
      buildTools: () => [probeTool(observed)]
    });

    const outcome = await executor.executeTask(context({ rootDir, hostStateDir, shape: "machine" }));

    expect(outcome.kind).toBe("completed");
    expect(observed).toHaveLength(1);
    expect(existsSync(path.join(hostStateDir, JOURNAL_RELATIVE))).toBe(true);
    expect(existsSync(path.join(hostStateDir, TRANSCRIPT_RELATIVE))).toBe(true);
  });
});

describe("executor host-state dir — crash resume reads from the SAME dir", () => {
  it("resumes from the checkpoint under hostStateDir, never the one under the workspace root", async () => {
    const rootDir = await scratch("omega-host-state-resume-ws-");
    const hostStateDir = await scratch("omega-host-state-resume-host-");
    const HOST_MARKER = "HOST-STATE-RESUME-MARKER-7f3a";
    const WORKSPACE_MARKER = "WORKSPACE-SHADOW-MARKER-0b19";
    // The checkpoint a prior drive would have written to the host state dir…
    writeTranscriptCheckpoint(hostStateDir, [
      { role: "user", content: "Probe where executor state lands." },
      { role: "assistant", content: HOST_MARKER }
    ], 1);
    // …and a decoy under the workspace root, which must NOT be consulted (precedence, not union).
    writeTranscriptCheckpoint(rootDir, [
      { role: "user", content: "Probe where executor state lands." },
      { role: "assistant", content: WORKSPACE_MARKER }
    ], 1);

    const seenHistories: Message[][] = [];
    const executor = createAgentLoopExecutor({
      provider: historyCapturingProvider(seenHistories),
      buildTools: () => []
    });

    const outcome = await executor.executeTask(context({ rootDir, hostStateDir }));

    expect(outcome.kind).toBe("completed");
    expect(seenHistories.length).toBeGreaterThan(0);
    const flattened = seenHistories
      .flat()
      .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
      .join("\n");
    expect(flattened).toContain(HOST_MARKER);
    expect(flattened).not.toContain(WORKSPACE_MARKER);
  });
});

describe("executor host-state dir — organ-activation checkpoint (grep-verified site, behaviorally pinned)", () => {
  it("lands the organ-activation state under hostStateDir and never under the workspace root", async () => {
    const rootDir = await scratch("omega-host-state-organ-ws-");
    const hostStateDir = await scratch("omega-host-state-organ-host-");
    const observed: string[] = [];
    const executor = createAgentLoopExecutor({
      provider: probeThenAnswerProvider(),
      buildTools: () => [probeTool(observed)],
      organs: () => ({}),
      organProfile: {
        profileId: "host-state-organ-profile",
        configuredSlots: ["contextManager"],
        observedEventKinds: ["model.responded"]
      }
    });

    const outcome = await executor.executeTask(context({ rootDir, hostStateDir }));

    expect(outcome.kind).toBe("completed");
    expect(observed).toHaveLength(1);
    // The activation checkpoint rides the SAME transcript file, under hostStateDir.
    const checkpoint = JSON.parse(await readFile(path.join(hostStateDir, TRANSCRIPT_RELATIVE), "utf8")) as {
      organActivation?: {
        committed?: { profileId?: string; runtimeInstances?: number };
      };
    };
    expect(checkpoint.organActivation?.committed?.profileId).toBe("host-state-organ-profile");
    expect(checkpoint.organActivation?.committed?.runtimeInstances).toBeGreaterThanOrEqual(1);
    // The workspace root stays CLEAN of executor-private state — nothing shadows into the sandbox.
    expect(await readdir(rootDir)).toEqual([]);
  });
});

describe("executor host-state dir — nested-scope checkpoint (grep-verified site, behaviorally pinned)", () => {
  it("writes the nested agent's transcript checkpoint under hostStateDir/.omega/nested, workspace root untouched", async () => {
    const { createHash } = await import("node:crypto");
    const rootDir = await scratch("omega-host-state-nested-ws-");
    const hostStateDir = await scratch("omega-host-state-nested-host-");
    const NESTED_SESSION = "nested-session-hs-1";

    // Scripted four-call sequence: root asks for the delegating tool; the NESTED run makes its own
    // tool call (a nested transcript checkpoint only exists for tool-bearing turns — the
    // `onTurnCommitted` boundary), then answers; the root then finishes. The nested generates happen
    // DURING the root tool's execution, so the order is deterministic.
    let call = 0;
    const provider: ModelProvider = {
      id: "host-state-nested-model",
      supports: ["text"],
      async generate() {
        call += 1;
        if (call === 1) {
          return {
            content: "",
            toolCalls: [{ id: "call-delegate", name: "delegate_probe", arguments: {} }],
            usage: { inputTokens: 4, outputTokens: 3 }
          };
        }
        if (call === 2) {
          return {
            content: "",
            toolCalls: [{ id: "call-nested-probe", name: "nested_probe_tool", arguments: {} }],
            usage: { inputTokens: 4, outputTokens: 3 }
          };
        }
        if (call === 3) {
          return { content: "nested done", usage: { inputTokens: 4, outputTokens: 2 } };
        }
        return { content: "root done", usage: { inputTokens: 5, outputTokens: 2 } };
      }
    };

    const executor = createAgentLoopExecutor({
      provider,
      buildTools: (_provider, _spec, _ctx, nestedRuntime) => [
        {
          name: "delegate_probe",
          description: "Delegate one probe question to a nested agent.",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          execute: async () => {
            const output = await nestedRuntime.run({
              agentId: "nested-probe",
              name: "Nested Probe",
              instructions: "Probe, then answer.",
              input: "Probe, then say done.",
              toolNames: ["nested_probe_tool"],
              sessionId: NESTED_SESSION
            });
            return { nested: output.content ?? "" };
          }
        } satisfies ToolDefinition,
        {
          name: "nested_probe_tool",
          description: "The nested agent's own probe (approval-free, so nested runs may hold it).",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          annotations: { readOnly: true, approval: { mode: "never" } },
          execute: () => ({ probed: true })
        } satisfies ToolDefinition
      ]
    });

    const outcome = await executor.executeTask(context({ rootDir, hostStateDir }));

    expect(outcome.kind).toBe("completed");
    // The nested scope's checkpoint file name is the sha256 of `nested:<sessionId>`.
    const digest = createHash("sha256").update(`nested:${NESTED_SESSION}`).digest("hex");
    const nestedRelative = path.join(".omega", "nested", `${digest}.transcript.v1.json`);
    expect(existsSync(path.join(hostStateDir, nestedRelative))).toBe(true);
    const nested = JSON.parse(await readFile(path.join(hostStateDir, nestedRelative), "utf8")) as {
      turns: number;
      messages: { role: string }[];
    };
    expect(nested.turns).toBeGreaterThanOrEqual(1);
    expect(nested.messages.length).toBeGreaterThan(0);
    // The workspace root got NONE of it: no `.omega`, no nested scope, nothing executor-private.
    expect(await readdir(rootDir)).toEqual([]);
  });
});
