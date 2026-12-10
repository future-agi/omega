import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileWorkflowRunStore,
  InMemoryOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  dispatchOmegaRuntimeAdapterBridge,
  type AgentWorkflow,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "@omega/core";
import { startOmegaGraphWorkflowRuntimeProvider } from "./index.js";

// A takeover re-runs the steps after the checkpoint. A tool call inside an agent step goes through the runtime's
// tool journal, as on any resume after an interruption, so a call that already succeeded is replayed, not sent again.
// A tool node is journaled the same way (the graph provider keeps a journal file beside a file run store), so a takeover
// does not run a tool node that already succeeded again.

const gate = { id: "gate", kind: "approval", config: { approvalId: "ship-gate", reason: "Approve release." } } as const;

const agentEffectWorkflow: AgentWorkflow = {
  id: "takeover-agent-effect",
  name: "Takeover agent effect",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    gate,
    { id: "pay", kind: "agent", config: { agent: { id: "payer", name: "Payer", instructions: "Charge once.", model: "charger", tools: ["charge"] }, inputFrom: "nodes.gate.approved" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.pay.content" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-pay", source: "gate", target: "pay" },
    { id: "pay-final", source: "pay", target: "final" }
  ]
};

const toolNodeWorkflow: AgentWorkflow = {
  id: "takeover-tool-node",
  name: "Takeover tool node",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    gate,
    { id: "pay", kind: "tool", config: { tool: "charge", arguments: { amount: 5 } } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.pay.content" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-pay", source: "gate", target: "pay" },
    { id: "pay-final", source: "pay", target: "final" }
  ]
};

/** Asks for one `charge` call, then answers once the tool result is in the conversation. */
class Charger implements ModelProvider {
  readonly id = "charger";
  readonly supports = ["text"] as const;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const answered = request.messages.some((message) => message.role === "tool");
    return answered ? { content: "charged" } : { content: "", toolCalls: [{ id: "call_1", name: "charge", arguments: { amount: 5 } }] };
  }
}

async function scenario(workflow: AgentWorkflow, body: (run: {
  effects: string[];
  resumeOnTakeoverProvider: () => Promise<Awaited<ReturnType<typeof dispatchOmegaRuntimeAdapterBridge>>>;
}) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-takeover-"));
  const storePath = path.join(dir, "runs.json");
  const effects: string[] = [];
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  class InterruptedStore extends FileWorkflowRunStore {
    override async save(input: Parameters<FileWorkflowRunStore["save"]>[0]) {
      if (input.run.status === "succeeded") throw new Error("interrupted before durable resume save");
      return super.save(input);
    }
  }
  const start = (store: FileWorkflowRunStore, checkpointReservationMaxAgeMs?: number) => startOmegaGraphWorkflowRuntimeProvider({
    id: "takeover_runtime", workflow, workflowStore: store,
    ...(checkpointReservationMaxAgeMs === undefined ? {} : { checkpointReservationMaxAgeMs }),
    runtimeFactory: () => new OmegaRuntime({
      providers: new ProviderRegistry().register(new Charger()),
      journal: { store: journal, runId: "takeover-journal" },
      tools: new ToolRegistry().register(defineTool({
        name: "charge", description: "Charge a card.", annotations: { idempotent: false },
        inputSchema: { type: "object", properties: { amount: { type: "number" } } },
        execute() { effects.push("charged"); return "charged"; }
      }))
    })
  });
  let provider = await start(new InterruptedStore(storePath));
  try {
    const dispatch = (p: typeof provider, input: Parameters<typeof dispatchOmegaRuntimeAdapterBridge>[1]) =>
      dispatchOmegaRuntimeAdapterBridge(p.manifest, input, { headers: p.headers });
    const first = await dispatch(provider, { operation: "workflow_run", objective: "Wait.", input: "packet", conversationId: "takeover" });
    expect(first.invocation.status).toBe("waiting");
    const checkpointId = String(((first.invocation.metadata as { responseMetadata?: { terminalCheckpointId?: string } }).responseMetadata)?.terminalCheckpointId);
    const metadata = { previousInvocationId: first.invocation.id, checkpointId };
    await provider.approve({ approvalId: "ship-gate", approved: true, approver: "release-manager", reason: "Approved.", invocationId: first.invocation.id });
    const interrupted = await dispatch(provider, { operation: "workflow_resume", objective: "Approve.", conversationId: "takeover", metadata });
    expect(interrupted.invocation.status).toBe("failed");
    expect(effects).toEqual(["charged"]);
    await provider.close();
    // The first boot is gone and its reservation is old: plant it as another boot's, a day ago.
    const store = new FileWorkflowRunStore(storePath);
    const waiting = (await store.list()).find((run) => run.status === "waiting")!;
    await store.saveIf!(waiting.id, (current) => current === undefined ? undefined : {
      workflow: current.workflow, input: current.input, run: current.run, streamEvents: current.streamEvents, createdAt: current.createdAt,
      metadata: {
        ...(current.metadata ?? {}),
        graphCheckpointResumes: { [checkpointId]: {
          invocationId: "crashed", reservedAt: new Date(Date.now() - 86_400_000).toISOString(),
          owner: { pid: 1, hostname: "elsewhere", instanceId: "other-boot" }
        } }
      }
    });
    provider = await start(store, 60_000);
    await body({
      effects,
      resumeOnTakeoverProvider: () => dispatch(provider, { operation: "workflow_resume", objective: "Approve.", conversationId: "takeover", metadata })
    });
  } finally {
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
}

describe("a checkpoint reservation taken over by age re-runs the steps after the checkpoint", () => {
  it("replays a succeeded tool call of an agent step from the journal and charges once", async () => {
    await scenario(agentEffectWorkflow, async ({ effects, resumeOnTakeoverProvider }) => {
      const resumed = await resumeOnTakeoverProvider();
      expect(resumed.invocation.status).toBe("succeeded");
      expect((resumed.invocation.metadata as { responseMetadata?: Record<string, unknown> }).responseMetadata?.checkpointReservationTakeover)
        .toMatchObject({ invocationId: "crashed" });
      expect(effects).toEqual(["charged"]);
    });
  });

  it("does not run a journaled tool node again on a takeover resume", async () => {
    await scenario(toolNodeWorkflow, async ({ effects, resumeOnTakeoverProvider }) => {
      const resumed = await resumeOnTakeoverProvider();
      expect(resumed.invocation.status).toBe("succeeded");
      expect(effects).toEqual(["charged"]);
    });
  });
});
