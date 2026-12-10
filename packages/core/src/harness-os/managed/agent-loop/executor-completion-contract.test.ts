/**
 * The managed agent-loop runs core's completion contract on its ROOT run (C8, phase-0 CHALLENGE §3
 * "C8."): a task that declares `completionContract` is not ended by an answer while a declared file is
 * missing, its terminal record carries the receipt, the two trace kinds reach the durable observation
 * lane, and a nested member run is not held to the root's deliverables. Before this, managed agents
 * used the changed runtime loop with no way to declare a contract or read its receipt.
 *
 * The managed runtime sandbox lists names only, so a declared file that IS there reads `unchecked`
 * (its kind and size cannot be read); a missing one is `unmet` and sends the model back.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type AgentGoalTaskInput,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord,
  type ManagedTaskResult
} from "../types.js";
import { createManagedAgentSpec } from "../spec.js";
import { createAgentLoopExecutor } from "./executor.js";
import type { ManagedRuntimeObservation } from "./observations.js";
import type { ManagedNestedAgentRuntime } from "./nested-runtime.js";
import type { MemoryEvent, ModelProvider, ModelRequest, ModelResponse, RunOutput, ToolDefinition } from "../../../index.js";

const scratchDirs: string[] = [];
afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Root responses in order (the last repeats); a nested member always answers without writing. */
function scriptedProvider(root: readonly ModelResponse[]): ModelProvider & { readonly rootRequests: ModelRequest[]; readonly memberRequests: ModelRequest[] } {
  const rootRequests: ModelRequest[] = [];
  const memberRequests: ModelRequest[] = [];
  return {
    id: "managed-contract-model",
    supports: ["text"],
    rootRequests,
    memberRequests,
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.agent.id.includes("member")) {
        memberRequests.push({ ...request, messages: [...request.messages] });
        return { content: "member finding", usage: { inputTokens: 2, outputTokens: 2 } };
      }
      rootRequests.push({ ...request, messages: [...request.messages] });
      return { usage: { inputTokens: 3, outputTokens: 2 }, ...root[Math.min(rootRequests.length - 1, root.length - 1)]! };
    }
  };
}

/** Approval-free, so a nested member is offered it too (members see only approval-free tools). */
const writeFileTool: ToolDefinition = {
  name: "write_file",
  description: "Write a text file in the workspace.",
  annotations: { approval: { mode: "never", reason: "hermetic fixture workspace" } },
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
    additionalProperties: false
  },
  execute: async (input, context) => {
    await context.sandbox.writeFile(String(input["path"]), String(input["content"]));
    return { written: String(input["path"]) };
  }
};

function write(id: string): ModelResponse {
  return { content: "", toolCalls: [{ id, name: "write_file", arguments: { path: "report.md", content: "# Report\n" } }] };
}

const GOAL: AgentGoalTaskInput = {
  kind: "agent-goal",
  goal: "Write report.md.",
  completionContract: { requiredOutputs: ["report.md"] }
};

interface Drive {
  readonly result: ManagedTaskResult;
  readonly provider: ReturnType<typeof scriptedProvider>;
  readonly observed: readonly ManagedRuntimeObservation[];
  readonly rootDir: string;
}

async function drive(input: AgentGoalTaskInput, root: readonly ModelResponse[], tools?: (nested: ManagedNestedAgentRuntime) => ToolDefinition[]): Promise<Drive> {
  const provider = scriptedProvider(root);
  const observed: ManagedRuntimeObservation[] = [];
  const executor = createAgentLoopExecutor({
    provider,
    buildTools: (_provider, _spec, _context, nestedRuntime) => tools?.(nestedRuntime) ?? [writeFileTool],
    observations: { sink: { record: (observation) => observed.push(observation) } }
  });
  const ctx = await agentGoalContext(input);
  const outcome = await executor.executeTask(ctx);
  if (outcome.kind !== "completed") throw new Error(`expected a completed drive, got ${outcome.kind}`);
  return { result: outcome.result, provider, observed, rootDir: ctx.workspace.rootDir };
}

function continuationsIn(requests: readonly ModelRequest[]): number {
  return requests.filter((request) => request.messages.at(-1)?.metadata?.["runtimeContinuation"] === "completion_contract").length;
}

describe("managed agent-loop: completionContract on the task", () => {
  it("sends an answer back while the declared file is missing, and the result carries the receipt", async () => {
    const { result, provider, observed, rootDir } = await drive(GOAL, [{ content: "Done." }, write("w1"), { content: "Wrote report.md." }]);

    expect(result.status).toBe("completed");
    expect(provider.rootRequests).toHaveLength(3);
    expect(continuationsIn(provider.rootRequests)).toBe(1);
    expect(String(provider.rootRequests[1]!.messages.at(-1)?.content)).toContain("missing or empty: report.md.");
    expect(readFileSync(path.join(rootDir, "report.md"), "utf8")).toBe("# Report\n");
    expect(result.finalMessage?.text).toBe("Wrote report.md.");
    // The managed sandbox lists names only: the written file is unchecked, not met, and nothing is missing.
    expect(result.completionContract).toEqual({
      protocol: "omega-completion-contract/v1",
      status: "unchecked",
      continuations: 1,
      missingOutputs: [],
      missingClaimedFiles: [],
      uncheckedPaths: ["report.md"]
    });
    const continued = observed.filter((observation) => observation.kind === "model.completion_contract.continued");
    expect(continued).toHaveLength(1);
    expect(continued[0]!.narration).toBe("show");

    // The same script without a contract ends on its first answer, as before, with no receipt field.
    const plain = await drive({ kind: "agent-goal", goal: "Write report.md." }, [{ content: "Done." }, write("w1")]);
    expect(plain.provider.rootRequests).toHaveLength(1);
    expect(Object.keys(plain.result)).not.toContain("completionContract");
  });

  it("completes with an unmet receipt, narrated, when the model never writes the file", async () => {
    const { result, provider, observed, rootDir } = await drive(GOAL, [{ content: "Done." }]);

    expect(result.status).toBe("completed");
    expect(provider.rootRequests).toHaveLength(2);
    expect(existsSync(path.join(rootDir, "report.md"))).toBe(false);
    expect(result.completionContract).toMatchObject({ status: "unmet", continuations: 1, missingOutputs: ["report.md"] });
    const unmet = observed.filter((observation) => observation.kind === "model.completion_contract.unmet");
    expect(unmet).toHaveLength(1);
    expect(unmet[0]!.narration).toBe("show-degraded");
  });

  it("holds the root run only: a nested member with tools is not sent back for the root's file", async () => {
    let member: RunOutput | undefined;
    const delegate = (nested: ManagedNestedAgentRuntime): ToolDefinition => ({
      name: "fixture_delegate",
      description: "Ask one member.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => {
        member = await nested.run({
          agentId: "member-researcher",
          name: "Member researcher",
          instructions: "Research.",
          input: "Find the facts.",
          toolNames: ["write_file"],
          sessionId: "member-1"
        });
        return { member: member.content };
      }
    });
    const { result, provider } = await drive(
      GOAL,
      [
        { content: "", toolCalls: [{ id: "d1", name: "fixture_delegate", arguments: {} }] },
        write("w1"),
        { content: "Wrote report.md." }
      ],
      (nested) => [writeFileTool, delegate(nested)]
    );

    // The member could write files, so a contract held against it would have sent it back.
    expect(provider.memberRequests[0]!.tools.map((tool) => tool.name)).toContain("write_file");
    expect(provider.memberRequests).toHaveLength(1);
    expect(continuationsIn(provider.memberRequests)).toBe(0);
    expect(member?.metadata?.["completionContract"]).toBeUndefined();
    expect(result.completionContract).toMatchObject({ continuations: 0, missingOutputs: [] });
  });

  it("fails the task before any model call when the contract names a path outside the workspace", async () => {
    const provider = scriptedProvider([{ content: "Done." }]);
    const executor = createAgentLoopExecutor({ provider, buildTools: () => [writeFileTool] });
    const ctx = await agentGoalContext({ kind: "agent-goal", goal: "Write it.", completionContract: { requiredOutputs: ["../escape.md"] } });
    await expect(executor.executeTask(ctx)).rejects.toMatchObject({
      name: "ManagedAgentError",
      code: "invalid_task_input",
      message: expect.stringContaining("completionContract.requiredOutputs[0]")
    });
    expect(provider.rootRequests).toHaveLength(0);
  });

});

async function agentGoalContext(input: AgentGoalTaskInput): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-managed-contract-"));
  scratchDirs.push(rootDir);
  const task = taskRecord(input);
  const spec = createManagedAgentSpec({
    id: task.agentId,
    name: "Managed Contract Agent",
    purpose: "Complete a hermetic managed fixture.",
    accountId: "account-fixture",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope-managed-contract",
      scope: "process",
      agentId: task.agentId
    },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "deny" }
  });
  let memorySequence = 0;
  return {
    task,
    spec,
    workspace: { id: "workspace-managed-contract", rootDir, providerId: "local-fixture", createdAt: "2026-10-20T00:00:00.000Z" },
    sandbox: {
      kind: "local",
      supportsHostWorkspaceFilesystem: true,
      createWorkspace: async () => { throw new Error("unexpected workspace creation"); },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => []
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memorySequence}` }) as MemoryEvent,
    recallMemory: async (recall: { tokenBudget?: number } | undefined) => ({
      protocol: "omega-memory-pack/v0",
      packedAt: "2026-10-20T00:00:00.000Z",
      tokenBudget: recall?.tokenBudget ?? 1024,
      tokensUsed: 0,
      items: [],
      dropped: []
    }),
    verify: async () => { throw new Error("unexpected verification"); },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created"
  } as unknown as ManagedTaskExecutionContext;
}

function taskRecord(input: AgentGoalTaskInput): ManagedTaskRecord {
  return {
    protocol: OMEGA_AGENT_TASK_PROTOCOL,
    id: "task-managed-contract",
    agentId: "managed-contract-agent",
    title: "Managed contract fixture",
    status: "running",
    input,
    lineage: {
      protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
      treeId: "tree-managed-contract",
      rootTaskId: "task-managed-contract",
      nodeId: "root",
      kind: "root",
      depth: 0,
      dependencies: []
    },
    cursor: 0,
    approvedStepIndexes: [],
    stepResults: [],
    approvals: [],
    spend: { costUsd: 0, tokens: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  } as unknown as ManagedTaskRecord;
}
