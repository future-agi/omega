import { createLocalSandboxProvider } from "@omega/core/harness-os-sandbox";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  createAgentLoopExecutor,
  createManagedAgentSpec,
  type AgentGoalTaskInput,
  type ManagedTaskExecutionContext
} from "@omega/core/harness-os-managed-agents";
import { scriptedModel } from "@omega/core/testing";

export async function main(
  subagentModelId = "scripted/researcher",
  modelIds: readonly string[] = ["scripted/researcher"],
  reportedModelId?: string,
  resolveModel = true
) {
  const usage = { inputTokens: 4, outputTokens: 2, totalTokens: 6 };
  const lead = scriptedModel({
    id: "lead-adapter",
    turns: [
      { toolCalls: [{ id: "call-1", name: "research", arguments: {} }], usage },
      { content: "Bees share locations with a waggle dance.", usage }
    ]
  });
  const researcher = scriptedModel({
    id: "researcher-adapter",
    turns: [{ content: "A waggle dance.", usage,
      ...(reportedModelId === undefined ? {} : { raw: { model: reportedModelId } }) }]
  });
  const executor = createAgentLoopExecutor({
    provider: lead,
    trace: { record(event) {
      if (event.kind === "model.subagent.served" && event.data.servedModelMismatch === true) {
        console.log("model.subagent.served: servedModelMismatch=true");
      }
    } },
    ...(resolveModel ? {
      resolveModelProvider: ({ ref }) =>
        ref.providerId === "scripted" && ref.modelId === "researcher" ? researcher : undefined
    } : {}),
    buildTools: (_provider, _spec, _ctx, members) => [{
      name: "research",
      description: "Ask a managed researcher about bees.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: true },
      async execute() {
        // Use the executor's member runtime so the task's model choice applies.
        const run = await members.run({
          agentId: "researcher", name: "Researcher", instructions: "Answer in one sentence.",
          input: "How do bees share locations?", toolNames: [], sessionId: "researcher-1"
        });
        if (typeof run.content !== "string") throw new Error("Expected a text answer.");
        return { answer: run.content };
      }
    }]
  });

  const input: AgentGoalTaskInput = {
    kind: "agent-goal",
    goal: "Ask the researcher how bees share locations.",
    subagentModelPolicy: { mode: "allowed-list", modelIds },
    subagentModelId
  };
  const spec = createManagedAgentSpec({
    id: "lead", name: "Lead", purpose: "Summarize the researcher's answer.", accountId: "local",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0", id: "scope", scope: "process", agentId: "lead"
    },
    sandboxPolicy: { kind: "local" }, approvalPolicy: { riskyActions: "deny" }
  });
  const sandbox = createLocalSandboxProvider({ baseDir: ".omega/managed-subagent-example" });
  const workspace = await sandbox.createWorkspace();
  try {
    const createdAt = workspace.createdAt;
    const ctx: ManagedTaskExecutionContext = {
      task: {
        protocol: OMEGA_AGENT_TASK_PROTOCOL, id: "task-1", agentId: spec.id,
        ownerAccountId: "local", title: "Research bee communication", status: "running", input,
        lineage: {
          protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL, treeId: "tree-1", rootTaskId: "task-1",
          nodeId: "root", kind: "root", depth: 0, dependencies: []
        },
        createdAt, updatedAt: createdAt, cursor: 0, approvedStepIndexes: [], approvals: [],
        stepResults: [], spend: { costUsd: 0, tokens: 0 }
      },
      spec, workspace, sandbox, artifacts: undefined,
      memoryEnabled: false,
      appendMemory: () => { throw new Error("This example does not write memory."); },
      recallMemory: async () => ({
        protocol: "omega-memory-pack/v0", packedAt: createdAt, tokenBudget: 0,
        tokensUsed: 0, items: [], dropped: []
      }),
      verify: async () => { throw new Error("This example does not verify commands."); },
      requestApproval: async () => ({ status: "denied", reason: "No approvals in this example." }),
      // Stub persistence for this one drive. A host implements durable ports for real tasks.
      commitStep: async () => {},
      recordModelAttempt: async () => "created",
      recordModelUsage: async () => "created"
    };
    const outcome = await executor.executeTask(ctx);
    if (outcome.kind === "completed") console.log(outcome.result.subagentModel);
    if (outcome.kind === "denied") console.log(outcome.result.failureCode, outcome.reason);
    return { outcome, lead, researcher };
  } finally {
    await sandbox.destroyWorkspace(workspace);
  }
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv.includes("--served-mismatch")) {
    await main(undefined, undefined, "researcher-v2");
  } else if (process.argv.includes("--unregistered-model")) {
    await main("scripted/alternate", ["scripted/alternate"]);
  } else if (process.argv.includes("--unlisted-model")) {
    await main("scripted/alternate");
  } else if (process.argv.includes("--invalid-list")) {
    await main("scripted/researcher", ["scripted/researcher", "scripted/not valid"]);
  } else if (process.argv.includes("--no-resolver")) {
    await main(undefined, undefined, undefined, false);
  } else {
    await main();
  }
}
