/**
 * A managed agent-goal drive built from REAL parts, for the binary-artifact integration and live tests:
 *
 *   - a real `LocalSandboxProvider` owns the workspace and runs every command (`terminal_exec` really
 *     spawns the script, which really writes the files);
 *   - the real core file and terminal tools, through the real managed runtime sandbox;
 *   - a real content-addressed artifact store;
 *   - a verifier that RUNS the receipt's host argv (what a daemon's oracle does), so a passed receipt
 *     means the bytes on disk really hash to the recorded digest;
 *   - the executor-private state in a separate host state dir, as a production host supplies it.
 *
 * Only the model is chosen by the caller: a scripted one (integration) or a real one (live).
 */

import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createArtifactFs, type ArtifactFS } from "../../../harness-os-artifact-fs.js";
import { LocalSandboxProvider } from "../../sandbox/local-provider.js";
import type { SandboxWorkspace } from "../../sandbox/types.js";
import { createCorePersonalTools } from "../../../personal-tools.js";
import type { MemoryEvent, ModelProvider, ToolDefinition } from "../../../index.js";
import { createManagedAgentSpec } from "../spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ExecutorOutcome,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord,
  type ManagedVerifyInput,
  type TaskStepResult
} from "../types.js";
import { createAgentLoopExecutor, type AgentLoopExecutorOptions } from "./executor.js";

const NEVER = { mode: "never" as const, reason: "fixture agent: its own sandbox only" };
const TOOL_NAMES = new Set(["file_list", "file_read", "file_write", "file_move", "terminal_exec"]);

export interface RealDrive {
  readonly tenant: string;
  readonly workspace: SandboxWorkspace;
  readonly hostStateDir: string;
  readonly store: ArtifactFS;
  readonly committed: TaskStepResult[];
  readonly verifications: ManagedVerifyInput[];
  readonly memory: { readonly kind?: string; readonly text?: string }[];
  run(provider: ModelProvider, options?: Partial<AgentLoopExecutorOptions>): Promise<ExecutorOutcome>;
}

const scratch: string[] = [];

export async function scratchDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

export async function cleanupRealDrives(): Promise<void> {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

/** The real core tools a chat agent uses for files and commands, with the fixture's approvals. */
export function realFileAndTerminalTools(): ToolDefinition[] {
  return createCorePersonalTools({ terminalApproval: NEVER, fileWriteApproval: NEVER, fileDeleteApproval: NEVER })
    .filter((tool) => TOOL_NAMES.has(tool.name));
}

export async function realLocalDrive(input: {
  readonly tenant: string;
  readonly goal: string;
  readonly store?: ArtifactFS;
  /** Host methods to replace. With a `requestApproval`, the agent's policy asks a person about risky actions. */
  readonly host?: Partial<Pick<ManagedTaskExecutionContext, "requestApproval" | "beginStep">> & {
    /** Runs before a step is recorded; a throw is a host that went away at that moment. */
    readonly beforeCommit?: (step: TaskStepResult) => void;
  };
}): Promise<RealDrive> {
  const provider = new LocalSandboxProvider({ baseDir: await scratchDir(`omega-drive-${input.tenant}-`) });
  const workspace = await provider.createWorkspace();
  const hostStateDir = await scratchDir(`omega-drive-state-${input.tenant}-`);
  const store = input.store ?? createArtifactFs({ root: await scratchDir(`omega-drive-store-${input.tenant}-`) });
  const verifications: ManagedVerifyInput[] = [];
  const memory: { kind?: string; text?: string }[] = [];
  const committed: TaskStepResult[] = [];
  const taskId = `task-${input.tenant}`;
  const task = {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: taskId,
    agentId: `agent-${input.tenant}`,
    ownerAccountId: `account-${input.tenant}`,
    title: "Binary artifacts",
    status: "running",
    input: { kind: "agent-goal", goal: input.goal },
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: `tree-${input.tenant}`,
      rootTaskId: taskId,
      nodeId: "root",
      kind: "root",
      depth: 0,
      childOrdinal: 0,
      path: ["root"]
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    // The host's durable step log: a later drive of the same task resumes from what earlier drives committed.
    stepResults: committed,
    spend: { costUsd: 0, tokens: 0 }
  } as unknown as ManagedTaskRecord;
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: `Analyst ${input.tenant}`,
    purpose: "Produce charts and spreadsheets in its own workspace.",
    accountId: task.ownerAccountId,
    memoryScope: { protocol: "omega-memory-scope-ref/v0", id: `scope-${input.tenant}`, scope: "process", agentId: task.agentId },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: input.host?.requestApproval === undefined ? "deny" : "require_approval" }
  });
  let memorySequence = 0;
  let receiptSequence = 0;
  const ctx = {
    task,
    spec,
    deployment: { processId: `process-${input.tenant}`, version: 1 },
    workspace,
    hostStateDir,
    sandbox: provider,
    artifacts: store,
    appendMemory: (append: { kind?: string; text?: string }) => {
      memory.push(append);
      return { id: `memory-${input.tenant}-${++memorySequence}` } as MemoryEvent;
    },
    recallMemory: async (recall: { tokenBudget?: number } | undefined) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: new Date().toISOString(),
      tokenBudget: recall?.tokenBudget ?? 1024,
      tokensUsed: 0,
      items: [],
      dropped: []
    }),
    verify: async (verifyInput: ManagedVerifyInput) => {
      verifications.push(verifyInput);
      receiptSequence += 1;
      try {
        execFileSync(verifyInput.command[0]!, verifyInput.command.slice(1), { stdio: "ignore", timeout: 30_000 });
        return { id: `gtr-${input.tenant}-${receiptSequence}`, status: "passed" };
      } catch {
        return { id: `gtr-${input.tenant}-${receiptSequence}`, status: "failed" };
      }
    },
    promoteWork: () => undefined,
    requestApproval: input.host?.requestApproval ?? (async () => ({ status: "approved" })),
    ...(input.host?.beginStep === undefined ? {} : { beginStep: input.host.beginStep }),
    commitStep: async (step: TaskStepResult) => {
      input.host?.beforeCommit?.(step);
      if (step.index !== committed.length) throw new Error(`non-contiguous step index ${step.index} after ${committed.length}`);
      committed.push(step);
    },
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
  return {
    tenant: input.tenant,
    workspace,
    hostStateDir,
    store,
    committed,
    verifications,
    memory,
    run: (model, options = {}) => createAgentLoopExecutor({
      provider: model,
      buildTools: () => realFileAndTerminalTools(),
      ...options
    }).executeTask(ctx)
  };
}
