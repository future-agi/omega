import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileWorkflowRunStore,
  InMemoryOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  SqliteOmegaDurableTaskJournalStore,
  SqliteWorkflowRunStore,
  ToolRegistry,
  defineTool,
  requireToolJournal,
  setDefaultToolJournal,
  workflowApprovalQueue,
  type AgentSpec,
  type AgentWorkflow,
  type ModelProvider,
  type ModelResponse
} from "@omega/core";
import { resetToolJournalDefaultsForTests } from "@omega/core/testing";
import {
  createOmegaGraphWorkflowRuntimeManifest,
  runOmegaGraphWorkflowRuntimeProviderKit,
  runOmegaGraphWorkflowRuntimeResumeSmoke,
  runOmegaGraphWorkflowRuntimeSessionCommunicationSmoke,
  runOmegaGraphWorkflowRuntimeSmoke,
  startOmegaGraphWorkflowRuntimeProvider
} from "./index.js";
import {
  dispatchOmegaRuntimeAdapterBridge,
  pollOmegaRuntimeAdapterInvocationStatus,
  validateOmegaRuntimeAdapterDocument
} from "@omega/core";

const analyst: AgentSpec = {
  id: "analyst",
  name: "Analyst",
  instructions: "Analyze the input.",
  model: "echo"
};

const reviewer: AgentSpec = {
  id: "reviewer",
  name: "Reviewer",
  instructions: "Review the prior step.",
  model: "echo"
};

const workflow: AgentWorkflow = {
  id: "graph-review-flow",
  name: "Graph Review Flow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "draft", kind: "agent", config: { agentId: "analyst" } },
    { id: "review", kind: "agent", config: { agentId: "reviewer", inputFrom: "nodes.draft.content" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
  ],
  edges: [
    { id: "input-draft", source: "input", target: "draft" },
    { id: "draft-review", source: "draft", target: "review" },
    { id: "review-final", source: "review", target: "final" }
  ]
};

const approvalWorkflow: AgentWorkflow = {
  id: "graph-approval-flow",
  name: "Graph Approval Flow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "gate", kind: "approval", config: { approvalId: "ship-gate", reason: "Approve release." } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.gate.approved" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-final", source: "gate", target: "final" }
  ]
};

const approvalReviewWorkflow: AgentWorkflow = {
  id: "graph-approval-review-flow",
  name: "Graph Approval Review Flow",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "gate", kind: "approval", config: { approvalId: "ship-gate", reason: "Approve release." } },
    { id: "draft", kind: "agent", config: { agentId: "analyst", inputFrom: "nodes.gate.approved" } },
    { id: "review", kind: "agent", config: { agentId: "reviewer", inputFrom: "nodes.draft.content" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
  ],
  edges: [
    { id: "input-gate", source: "input", target: "gate" },
    { id: "gate-draft", source: "gate", target: "draft" },
    { id: "draft-review", source: "draft", target: "review" },
    { id: "review-final", source: "review", target: "final" }
  ]
};

/** Counts model calls, so a test can see whether post-approval agent nodes ran again. */
class CountingModel implements ModelProvider {
  readonly id = "counting";
  readonly supports = ["text"] as const;
  calls = 0;

  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    return { content: `draft ${this.calls}` };
  }
}

/** Throws on its first `failures` calls, then answers like CountingModel. */
class FlakyModel extends CountingModel {
  constructor(private readonly failures: number) {
    super();
  }

  override async generate(): Promise<ModelResponse> {
    if (this.calls < this.failures) {
      this.calls += 1;
      throw new Error("model temporarily unavailable");
    }
    return super.generate();
  }
}

const countingApprovalReviewWorkflow: AgentWorkflow = {
  ...approvalReviewWorkflow,
  id: "graph-approval-counting-flow",
  nodes: approvalReviewWorkflow.nodes.map((node) =>
    node.kind === "agent"
      ? { ...node, config: { ...node.config, agent: { id: String(node.id), name: String(node.id), instructions: "Work.", model: "counting" } } }
      : node
  )
};

type GraphProvider = Awaited<ReturnType<typeof startOmegaGraphWorkflowRuntimeProvider>>;

/** Every call carries the provider's bearer token. */
function dispatchTo(provider: GraphProvider, input: Parameters<typeof dispatchOmegaRuntimeAdapterBridge>[1]) {
  return dispatchOmegaRuntimeAdapterBridge(provider.manifest, input, { headers: provider.headers });
}

function pollFrom(provider: GraphProvider, invocation: Parameters<typeof pollOmegaRuntimeAdapterInvocationStatus>[1]) {
  return pollOmegaRuntimeAdapterInvocationStatus(provider.manifest, invocation, { headers: provider.headers });
}

/** Approve ship-gate through the approval call, which names the approver (never request metadata). */
function approveShipGate(provider: GraphProvider, target: { invocationId?: string; conversationId?: string }) {
  return provider.approve({ approvalId: "ship-gate", approved: true, approver: "release-manager", reason: "Approved.", ...target });
}

function terminalCheckpointId(invocation: { metadata?: unknown }): string {
  return String(((invocation.metadata as { responseMetadata?: { terminalCheckpointId?: string } } | undefined)?.responseMetadata)?.terminalCheckpointId);
}

describe("@omega/workflow-graph-provider", () => {
  it("creates a graph workflow manifest without naming external players as primitives", () => {
    const manifest = createOmegaGraphWorkflowRuntimeManifest({
      id: "graph_workflow_runtime",
      workflow,
      agents: [analyst, reviewer]
    }, "http://127.0.0.1:8789");

    expect(manifest).toMatchObject({
      protocol: "omega-runtime-adapter-bridge/v0",
      id: "graph_workflow_runtime",
      kind: "workflow_runtime",
      endpoint: "http://127.0.0.1:8789/invoke",
      statusEndpoint: "http://127.0.0.1:8789/status/{invocationId}",
      metadata: expect.objectContaining({
        concreteProviderPackage: "@omega/workflow-graph-provider",
        workflowId: "graph-review-flow",
        nodeCount: 4,
        edgeCount: 3
      }),
      capabilities: expect.arrayContaining(["workflow_run", "workflow_resume", "checkpoint"])
    });
    expect(JSON.stringify(manifest)).not.toMatch(/langgraph|deepagent|livekit/i);
    expect(validateOmegaRuntimeAdapterDocument(manifest).ok).toBe(true);
  });

  it("executes an AgentWorkflow graph through the neutral runtime-adapter bridge", async () => {
    const provider = await startOmegaGraphWorkflowRuntimeProvider({
      id: "graph_workflow_runtime",
      workflow,
      agents: [analyst, reviewer]
    });
    try {
      const dispatch = await dispatchTo(provider, {
        operation: "workflow_run",
        objective: "Review graph runtime.",
        input: "ship omega",
        expectedEvidence: ["eval:omega-graph-workflow-provider-smoke"]
      });
      const poll = await pollFrom(provider, dispatch.invocation);

      expect(dispatch.invocation).toMatchObject({
        adapterId: "graph_workflow_runtime",
        operation: "workflow_run",
        status: "succeeded",
        output: "Echo: Echo: ship omega"
      });
      expect(dispatch.invocation.traceRefs?.[0]).toMatch(/^trace:/);
      expect(dispatch.invocation.artifactRefs).toEqual(expect.arrayContaining([
        expect.stringContaining("workflow:graph-review-flow:run:"),
        expect.stringContaining("checkpoint:")
      ]));
      expect(dispatch.invocation.metadata?.responseMetadata).toMatchObject({
        providerPackage: "@omega/workflow-graph-provider",
        workflowId: "graph-review-flow",
        workflowStatus: "succeeded",
        stepCount: 4,
        checkpointCount: 5,
        resolvedValuesPersisted: false
      });
      expect(poll.invocation).toMatchObject({
        status: "succeeded",
        output: "Echo: Echo: ship omega"
      });
    } finally {
      await provider.close();
    }
  });

  it("resumes a waiting graph workflow from checkpoint evidence through the bridge", async () => {
    const provider = await startOmegaGraphWorkflowRuntimeProvider({
      id: "graph_approval_runtime",
      workflow: approvalWorkflow
    });
    try {
      const first = await dispatchTo(provider, {
        operation: "workflow_run",
        objective: "Run approval graph until it waits.",
        input: "release packet",
        rootInvocationId: "invoke_root_graph_approval",
        conversationId: "release-approval-1",
        expectedEvidence: ["eval:omega-graph-workflow-provider-smoke"]
      });

      expect(first.invocation).toMatchObject({
        adapterId: "graph_approval_runtime",
        operation: "workflow_run",
        status: "waiting",
        rootInvocationId: "invoke_root_graph_approval"
      });
      expect(first.invocation.artifactRefs).toEqual(expect.arrayContaining([
        expect.stringContaining("workflow:graph-approval-flow:run:"),
        expect.stringContaining("checkpoint:")
      ]));
      expect(first.invocation.metadata?.responseMetadata).toMatchObject({
        workflowId: "graph-approval-flow",
        workflowStatus: "waiting",
        terminalCheckpointPhase: "waiting",
        waitingNodeIds: ["gate"],
        resumeOperation: "workflow_resume",
        resolvedValuesPersisted: false
      });

      const checkpointId = String((first.invocation.metadata?.responseMetadata as { terminalCheckpointId?: string }).terminalCheckpointId);
      const approval = await provider.approve({
        invocationId: first.invocation.id,
        checkpointId,
        approvalId: "ship-gate",
        approved: true,
        approver: "release-manager",
        reason: "Release evidence is acceptable."
      });
      expect(approval).toMatchObject({ approvalId: "ship-gate", approved: true, approver: "release-manager", nodeId: "gate", checkpointId, invocationId: first.invocation.id });
      const resumed = await dispatchTo(provider, {
        operation: "workflow_resume",
        objective: "Approve waiting graph workflow.",
        parentInvocationId: first.invocation.id,
        rootInvocationId: "invoke_root_graph_approval",
        input: "release packet",
        conversationId: "release-approval-1",
        expectedEvidence: ["eval:omega-graph-workflow-provider-smoke"],
        metadata: { checkpointId }
      });
      const poll = await pollFrom(provider, resumed.invocation);

      expect(resumed.invocation).toMatchObject({
        adapterId: "graph_approval_runtime",
        operation: "workflow_resume",
        status: "succeeded",
        parentInvocationId: first.invocation.id,
        rootInvocationId: "invoke_root_graph_approval",
        output: "true"
      });
      expect(resumed.invocation.metadata?.responseMetadata).toMatchObject({
        workflowId: "graph-approval-flow",
        workflowStatus: "succeeded",
        stepCount: 4,
        resumedFromInvocationId: first.invocation.id,
        resumedFromCheckpointId: checkpointId,
        approvalDecisions: [expect.objectContaining({ approvalId: "ship-gate", approved: true, approver: "release-manager" })]
      });
      expect(poll.invocation).toMatchObject({
        status: "succeeded",
        output: "true"
      });
      expect(JSON.stringify(resumed.invocation)).not.toMatch(/langgraph|deepagent|livekit/i);
    } finally {
      await provider.close();
    }
  });

  it("resumes a waiting graph workflow after provider restart when a workflow store is configured", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-provider-runs-"));
    const storePath = path.join(dir, "workflow-runs.json");
    let firstProvider: Awaited<ReturnType<typeof startOmegaGraphWorkflowRuntimeProvider>> | undefined;
    let secondProvider: Awaited<ReturnType<typeof startOmegaGraphWorkflowRuntimeProvider>> | undefined;
    try {
      firstProvider = await startOmegaGraphWorkflowRuntimeProvider({
        id: "graph_durable_approval_runtime",
        workflow: approvalWorkflow,
        workflowStore: new FileWorkflowRunStore(storePath)
      });
      const first = await dispatchTo(firstProvider, {
        operation: "workflow_run",
        objective: "Run durable approval graph until it waits.",
        input: "release packet",
        conversationId: "durable-release-approval-1",
        expectedEvidence: ["eval:omega-graph-workflow-provider-smoke"]
      });
      const checkpointId = String((first.invocation.metadata?.responseMetadata as { terminalCheckpointId?: string }).terminalCheckpointId);
      expect(first.invocation.status).toBe("waiting");
      expect(checkpointId).toMatch(/^workflow_checkpoint_/);
      await firstProvider.close();
      firstProvider = undefined;

      secondProvider = await startOmegaGraphWorkflowRuntimeProvider({
        id: "graph_durable_approval_runtime",
        workflow: approvalWorkflow,
        workflowStore: new FileWorkflowRunStore(storePath)
      });
      await secondProvider.approve({
        invocationId: first.invocation.id,
        approvalId: "ship-gate",
        approved: true,
        approver: "release-manager",
        reason: "Restart recovery evidence is acceptable."
      });
      const resumed = await dispatchTo(secondProvider, {
        operation: "workflow_resume",
        objective: "Approve waiting durable graph workflow after restart.",
        input: "release packet",
        conversationId: "durable-release-approval-1",
        expectedEvidence: ["eval:omega-graph-workflow-provider-smoke"],
        metadata: {
          previousInvocationId: first.invocation.id,
          checkpointId
        }
      });

      expect(resumed.invocation).toMatchObject({
        adapterId: "graph_durable_approval_runtime",
        operation: "workflow_resume",
        status: "succeeded",
        output: "true"
      });
      expect(resumed.invocation.metadata?.responseMetadata).toMatchObject({
        workflowId: "graph-approval-flow",
        workflowStatus: "succeeded",
        resumedFromInvocationId: first.invocation.id,
        resumedFromCheckpointId: checkpointId,
        resolvedValuesPersisted: false
      });
      const persisted = await new FileWorkflowRunStore(storePath).list();
      expect(persisted.map((record) => record.status)).toEqual(["waiting", "succeeded"]);
      expect(persisted.map((record) => record.metadata?.adapterInvocationId)).toEqual([
        first.invocation.id,
        resumed.invocation.id
      ]);
      // The approved checkpoint is superseded by the resumed record: no ghost approval stays queued.
      expect(workflowApprovalQueue(persisted).map((approval) => approval.id)).toEqual([]);
      expect(persisted[1]?.metadata).toMatchObject({
        resumedFromInvocationId: first.invocation.id,
        resumedFromRunId: persisted[0]?.id,
        resumedFromCheckpointId: checkpointId
      });
    } finally {
      await firstProvider?.close();
      await secondProvider?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses to resume a checkpoint a second time instead of re-running post-approval steps (W-012)", async () => {
    const model = new CountingModel();
    const provider = await startOmegaGraphWorkflowRuntimeProvider({
      id: "graph_resume_once_runtime",
      workflow: countingApprovalReviewWorkflow,
      runtimeFactory: () => new OmegaRuntime({ providers: new ProviderRegistry().register(model) })
    });
    try {
      const first = await dispatchTo(provider, {
        operation: "workflow_run",
        objective: "Run until the gate waits.",
        input: "release packet",
        conversationId: "resume-once-1"
      });
      expect(first.invocation.status).toBe("waiting");
      const checkpointId = terminalCheckpointId(first.invocation);
      const resumeWithIds = (objective: string) => dispatchTo(provider, {
        operation: "workflow_resume",
        objective,
        conversationId: "resume-once-1",
        metadata: { previousInvocationId: first.invocation.id, checkpointId }
      });

      await approveShipGate(provider, { invocationId: first.invocation.id });
      const resumed = await resumeWithIds("Approve.");
      expect(resumed.invocation.status).toBe("succeeded");
      expect(model.calls).toBe(2);

      // Before: the same checkpoint resumed again, re-running draft and review (4 model calls).
      const replay = await resumeWithIds("Approve again.");
      expect(replay.invocation.status).toBe("failed");
      expect(replay.invocation.output).toMatch(
        new RegExp(`checkpoint ${checkpointId} of run \\S+ was already resumed by run \\S+`)
      );
      expect(model.calls).toBe(2);

      // A conversation-only resume finds the answered checkpoint in the resumed run's history and refuses too.
      const conversationOnly = await dispatchTo(provider, {
        operation: "workflow_resume",
        objective: "Approve by conversation.",
        conversationId: "resume-once-1"
      });
      expect(conversationOnly.invocation.status).toBe("failed");
      expect(conversationOnly.invocation.output).toContain("was already resumed");
      // ...and an approval of the answered wait is refused before anything is recorded.
      await expect(approveShipGate(provider, { invocationId: first.invocation.id })).rejects.toThrow(/was already resumed/);
      expect(model.calls).toBe(2);
    } finally {
      await provider.close();
    }
  });

  it("keeps one resumed record per checkpoint in the workflow store across provider restarts (W-012)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-provider-resume-once-"));
    const storePath = path.join(dir, "workflow-runs.json");
    const model = new CountingModel();
    const start = () => startOmegaGraphWorkflowRuntimeProvider({
      id: "graph_durable_resume_once_runtime",
      workflow: countingApprovalReviewWorkflow,
      workflowStore: new FileWorkflowRunStore(storePath),
      runtimeFactory: () => new OmegaRuntime({ providers: new ProviderRegistry().register(model) })
    });
    let provider = await start();
    try {
      const first = await dispatchTo(provider, {
        operation: "workflow_run",
        objective: "Run until the gate waits.",
        input: "release packet",
        conversationId: "durable-resume-once-1"
      });
      const checkpointId = terminalCheckpointId(first.invocation);
      const resumeWithIds = () => dispatchTo(provider, {
        operation: "workflow_resume",
        objective: "Approve.",
        conversationId: "durable-resume-once-1",
        metadata: { previousInvocationId: first.invocation.id, checkpointId }
      });
      // Recorded before the restart: the decision is kept on the waiting run's record and applied after it.
      await approveShipGate(provider, { invocationId: first.invocation.id });
      await provider.close();
      provider = await start();
      expect((await resumeWithIds()).invocation.status).toBe("succeeded");
      expect(model.calls).toBe(2);

      await provider.close();
      provider = await start();
      const replay = await resumeWithIds();
      expect(replay.invocation.status).toBe("failed");
      expect(replay.invocation.output).toContain(`checkpoint ${checkpointId} of run `);
      expect(replay.invocation.output).toContain("was already resumed by run ");

      // After another restart, a conversation-only resume must not pick the answered waiting record.
      await provider.close();
      provider = await start();
      const conversationOnly = await dispatchTo(provider, {
        operation: "workflow_resume",
        objective: "Approve by conversation.",
        conversationId: "durable-resume-once-1"
      });
      expect(conversationOnly.invocation.status).toBe("failed");
      expect(conversationOnly.invocation.output).toContain("was already resumed");

      expect(model.calls).toBe(2);
      const persisted = await new FileWorkflowRunStore(storePath).list();
      // Before: [waiting, succeeded, succeeded, succeeded] - each replay stored another run.
      expect(persisted.map((record) => record.status)).toEqual(["waiting", "succeeded"]);
      expect(workflowApprovalQueue(persisted)).toEqual([]);
    } finally {
      await provider.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends a tool effect once when a resume is interrupted before the resumed record is saved", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-interrupted-save-"));
    const storePath = path.join(dir, "runs.json");
    const effects: string[] = [];
    class InterruptedStore extends FileWorkflowRunStore {
      override async save(input: Parameters<FileWorkflowRunStore["save"]>[0]) {
        if (input.run.status === "succeeded") throw new Error("interrupted before durable resume save");
        return super.save(input);
      }
    }
    const effectWorkflow: AgentWorkflow = {
      ...approvalWorkflow,
      id: "interrupted-effect",
      nodes: [
        ...approvalWorkflow.nodes.filter((node) => node.id !== "final"),
        { id: "effect", kind: "tool", config: { tool: "external_effect", arguments: {} } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.effect.content" } }
      ],
      edges: [
        { id: "input-gate", source: "input", target: "gate" },
        { id: "gate-effect", source: "gate", target: "effect" },
        { id: "effect-final", source: "effect", target: "final" }
      ]
    };
    const start = (store: FileWorkflowRunStore) => startOmegaGraphWorkflowRuntimeProvider({
      id: "interrupted_effect_runtime", workflow: effectWorkflow, workflowStore: store,
      runtimeFactory: () => new OmegaRuntime({ tools: new ToolRegistry().register(defineTool({
        name: "external_effect", description: "Record a stand-in external effect.",
        inputSchema: { type: "object", properties: {} },
        execute() { effects.push("sent"); return "sent"; }
      })) })
    });
    let provider = await start(new InterruptedStore(storePath));
    try {
      const first = await dispatchTo(provider, {
        operation: "workflow_run", objective: "Wait for approval.", input: "packet", conversationId: "interrupted"
      });
      expect(first.invocation.status).toBe("waiting");
      const metadata = { previousInvocationId: first.invocation.id, checkpointId: terminalCheckpointId(first.invocation) };
      const resume = () => dispatchTo(provider, {
        operation: "workflow_resume", objective: "Approve.", conversationId: "interrupted", metadata
      });
      await approveShipGate(provider, { invocationId: first.invocation.id });
      const interrupted = await resume();
      expect(interrupted.invocation.status).toBe("failed");
      expect(interrupted.invocation.output).toContain("interrupted before durable resume save");
      expect(effects).toEqual(["sent"]);
      expect((await new FileWorkflowRunStore(storePath).list()).map((run) => run.status)).toEqual(["waiting"]);
      await provider.close();
      provider = await start(new FileWorkflowRunStore(storePath));
      expect((await resume()).invocation.status).toBe("succeeded");
      expect(effects).toEqual(["sent"]);
      expect((await resume()).invocation.status).toBe("failed");
      expect(effects).toHaveLength(1);
    } finally {
      await provider.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps a durable tool journal beside a file run store and warns once when the store is in memory", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-tool-journal-"));
    const effects: string[] = [];
    const make = () => new OmegaRuntime({ tools: new ToolRegistry().register(defineTool({
      name: "external_effect", description: "Record a stand-in external effect.",
      inputSchema: { type: "object", properties: {} },
      execute() { effects.push("sent"); return "sent"; }
    })) });
    const effectOnly: AgentWorkflow = {
      id: "journal-default", name: "Journal default", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "effect", kind: "tool", config: { tool: "external_effect", arguments: {} } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.effect.content" } }
      ],
      edges: [{ id: "i-e", source: "input", target: "effect" }, { id: "e-f", source: "effect", target: "final" }]
    };
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("omega.workflowToolJournalWarned")];
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      const durable = await startOmegaGraphWorkflowRuntimeProvider({
        id: "journal_default_file", workflow: effectOnly, workflowStore: new FileWorkflowRunStore(path.join(dir, "runs.json")), runtimeFactory: make
      });
      await dispatchTo(durable, { operation: "workflow_run", objective: "Run.", input: "x", conversationId: "durable" });
      await durable.close();
      expect(warn).not.toHaveBeenCalled();
      expect((await readdir(dir)).some((name) => name.includes("tool-journal"))).toBe(true);
      const memory = await startOmegaGraphWorkflowRuntimeProvider({ id: "journal_default_memory", workflow: effectOnly, runtimeFactory: make });
      await dispatchTo(memory, { operation: "workflow_run", objective: "Run.", input: "x", conversationId: "m1" });
      await dispatchTo(memory, { operation: "workflow_run", objective: "Run.", input: "x", conversationId: "m2" });
      await memory.close();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });

  describe("tool journal precedence on a file run store", () => {
    afterEach(() => resetToolJournalDefaultsForTests());
    const effectOnly: AgentWorkflow = {
      id: "journal-precedence", name: "Journal precedence", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "effect", kind: "tool", config: { tool: "external_effect", arguments: {} } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.effect.content" } }
      ],
      edges: [{ id: "i-e", source: "input", target: "effect" }, { id: "e-f", source: "effect", target: "final" }]
    };
    const setup = async (effects: string[], journal?: false) => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-journal-precedence-"));
      const provider = await startOmegaGraphWorkflowRuntimeProvider({
        id: "journal_precedence", workflow: effectOnly, workflowStore: new FileWorkflowRunStore(path.join(dir, "runs.json")),
        ...(journal === false ? { journal } : {}),
        runtimeFactory: () => new OmegaRuntime({ tools: new ToolRegistry().register(defineTool({
          name: "external_effect", description: "Record a stand-in external effect.",
          inputSchema: { type: "object", properties: {} },
          execute() { effects.push("sent"); return "sent"; }
        })) })
      });
      return { dir, provider };
    };
    const journalFiles = async (dir: string) => (await readdir(dir)).filter((name) => name.includes("tool-journal"));

    it("writes to the process default, not the file beside the run store", async () => {
      const defaults = new InMemoryOmegaDurableTaskJournalStore();
      setDefaultToolJournal({ store: defaults, runId: "host-default" });
      const effects: string[] = [];
      const { dir, provider } = await setup(effects);
      try {
        await dispatchTo(provider, { operation: "workflow_run", objective: "Run.", input: "x", conversationId: "default-wins" });
        expect(effects).toEqual(["sent"]);
        expect((await defaults.list()).map((record) => record.status)).toEqual(["succeeded"]);
        expect(await journalFiles(dir)).toEqual([]);
      } finally {
        await provider.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("writes to the file beside the run store when there is no process default", async () => {
      const effects: string[] = [];
      const { dir, provider } = await setup(effects);
      try {
        await dispatchTo(provider, { operation: "workflow_run", objective: "Run.", input: "x", conversationId: "run-store" });
        expect(effects).toEqual(["sent"]);
        expect((await journalFiles(dir)).length).toBeGreaterThan(0);
      } finally {
        await provider.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("keeps no journal with journal: false, even with a process default", async () => {
      const defaults = new InMemoryOmegaDurableTaskJournalStore();
      setDefaultToolJournal({ store: defaults, runId: "host-default" });
      const effects: string[] = [];
      const { dir, provider } = await setup(effects, false);
      try {
        await dispatchTo(provider, { operation: "workflow_run", objective: "Run.", input: "x", conversationId: "off" });
        expect(effects).toEqual(["sent"]);
        expect(await defaults.list()).toEqual([]);
        expect(await journalFiles(dir)).toEqual([]);
      } finally {
        await provider.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("refuses a workflow with a tool node before any node runs when a journal is required and journal: false", async () => {
      requireToolJournal();
      const effects: string[] = [];
      const { dir, provider } = await setup(effects, false);
      try {
        const result = await dispatchTo(provider, { operation: "workflow_run", objective: "Run.", input: "x", conversationId: "required" });
        expect(effects).toEqual([]);
        expect(result.invocation.status).toBe("failed");
        expect(JSON.stringify(result.invocation)).toContain("a tool journal is required for workflows with tool nodes on this host");
      } finally {
        await provider.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe("tool journal on a SQLite run store", () => {
    const effectWorkflow = (): AgentWorkflow => ({
      ...approvalWorkflow,
      id: "sqlite-journal-effect",
      nodes: [
        ...approvalWorkflow.nodes.filter((node) => node.id !== "final"),
        { id: "effect", kind: "tool", config: { tool: "external_effect", arguments: {} } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.effect.content" } }
      ],
      edges: [
        { id: "input-gate", source: "input", target: "gate" },
        { id: "gate-effect", source: "gate", target: "effect" },
        { id: "effect-final", source: "effect", target: "final" }
      ]
    });
    // A run store that fails the save of a finished resumed run, as a process killed just before it would.
    const interruptedSqliteStore = async (file: string) => {
      const store = await SqliteWorkflowRunStore.open(file);
      const save = store.save.bind(store);
      store.save = async (input) => {
        if (input.run.status === "succeeded" || input.run.status === "failed") throw new Error("interrupted before durable resume save");
        return save(input);
      };
      return store;
    };
    const resetWarning = () => { delete (globalThis as Record<symbol, unknown>)[Symbol.for("omega.workflowToolJournalWarned")]; };
    const runtimeWith = (effects: string[], throwAfterEffect: boolean) => () => new OmegaRuntime({ tools: new ToolRegistry().register(defineTool({
      name: "external_effect", description: "Record a stand-in external effect.",
      inputSchema: { type: "object", properties: {} },
      execute() { effects.push("sent"); if (throwAfterEffect) throw new Error("connection lost after send"); return "sent"; }
    })) });
    const startOn = (store: SqliteWorkflowRunStore, effects: string[], options: { throwAfterEffect?: boolean; journal?: false } = {}) =>
      startOmegaGraphWorkflowRuntimeProvider({
        id: "sqlite_journal_runtime", workflow: effectWorkflow(), workflowStore: store,
        ...(options.journal === false ? { journal: false as const } : {}),
        runtimeFactory: runtimeWith(effects, options.throwAfterEffect === true)
      });
    const approveAndResume = async (provider: Awaited<ReturnType<typeof startOn>>, conversationId: string) => {
      const first = await dispatchTo(provider, { operation: "workflow_run", objective: "Wait for approval.", input: "packet", conversationId });
      expect(first.invocation.status).toBe("waiting");
      await approveShipGate(provider, { invocationId: first.invocation.id });
      const metadata = { previousInvocationId: first.invocation.id, checkpointId: terminalCheckpointId(first.invocation) };
      return { metadata, resume: (target: Awaited<ReturnType<typeof startOn>> = provider) => dispatchTo(target, { operation: "workflow_resume", objective: "Approve.", conversationId, metadata }) };
    };

    it("refuses a non-idempotent tool node whose earlier attempt did not finish, across a provider restart", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-sqlite-journal-"));
      const dbPath = path.join(dir, "runs.sqlite");
      const effects: string[] = [];
      // The tool sends, then the process is interrupted before the resumed run is saved: the journal holds a
      // `failed` record for the node and the run store still holds the waiting checkpoint.
      let provider = await startOn(await interruptedSqliteStore(dbPath), effects, { throwAfterEffect: true });
      try {
        const { resume } = await approveAndResume(provider, "sqlite-refuse");
        expect((await resume()).invocation.output).toContain("interrupted before durable resume save");
        expect(effects).toEqual(["sent"]);
        await provider.close();
        provider = await startOn(await SqliteWorkflowRunStore.open(dbPath), effects, { throwAfterEffect: true });
        const again = await resume(provider);
        expect(effects).toEqual(["sent"]);
        expect(again.invocation.status).toBe("failed");
        expect(JSON.stringify(again.invocation)).toContain("its external effect is indeterminate, so Omega will not execute it again");
      } finally {
        await provider.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("replays a succeeded tool node after a provider restart, and keeps the journal in the run database", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-sqlite-journal-"));
      const dbPath = path.join(dir, "runs.sqlite");
      const effects: string[] = [];
      let provider = await startOn(await interruptedSqliteStore(dbPath), effects);
      try {
        const { resume } = await approveAndResume(provider, "sqlite-replay");
        expect((await resume()).invocation.output).toContain("interrupted before durable resume save");
        expect(effects).toEqual(["sent"]);
        await provider.close();
        provider = await startOn(await SqliteWorkflowRunStore.open(dbPath), effects);
        expect((await resume(provider)).invocation.status).toBe("succeeded");
        expect(effects).toEqual(["sent"]);
        // The journal is a table in the run database itself: no sibling file, and the records are there.
        expect((await readdir(dir)).filter((name) => name.includes("tool-journal"))).toEqual([]);
        const journal = await SqliteOmegaDurableTaskJournalStore.open(dbPath);
        expect((await journal.list()).map((record) => record.status)).toEqual(["succeeded"]);
      } finally {
        await provider.close();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("gives an in-memory SQLite store no journal and warns once", async () => {
      resetWarning();
      const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      const effects: string[] = [];
      const provider = await startOn(await SqliteWorkflowRunStore.open(":memory:"), effects);
      try {
        await dispatchTo(provider, { operation: "workflow_run", objective: "Run.", input: "x", conversationId: "m1" });
        await dispatchTo(provider, { operation: "workflow_run", objective: "Run.", input: "x", conversationId: "m2" });
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        await provider.close();
      }
    });

    it("keeps no journal and no warning with journal: false", async () => {
      resetWarning();
      const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
      const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-sqlite-journal-"));
      const dbPath = path.join(dir, "runs.sqlite");
      const provider = await startOn(await SqliteWorkflowRunStore.open(dbPath), [], { journal: false });
      try {
        const { resume } = await approveAndResume(provider, "sqlite-off");
        expect((await resume()).invocation.status).toBe("succeeded");
        expect(warn).not.toHaveBeenCalled();
        expect(await (await SqliteOmegaDurableTaskJournalStore.open(dbPath)).list()).toEqual([]);
      } finally {
        warn.mockRestore();
        await provider.close();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it("retries a failed resume by conversation from the failed run's terminal checkpoint", async () => {
    const model = new FlakyModel(1);
    const provider = await startOmegaGraphWorkflowRuntimeProvider({
      id: "graph_retry_failed_resume_runtime",
      workflow: countingApprovalReviewWorkflow,
      runtimeFactory: () => new OmegaRuntime({ providers: new ProviderRegistry().register(model) })
    });
    try {
      const first = await dispatchTo(provider, {
        operation: "workflow_run",
        objective: "Run until the gate waits.",
        input: "release packet",
        conversationId: "retry-failed-1"
      });
      expect(first.invocation.status).toBe("waiting");
      const resumeByConversation = (objective: string) => dispatchTo(provider, {
        operation: "workflow_resume",
        objective,
        conversationId: "retry-failed-1"
      });

      await approveShipGate(provider, { conversationId: "retry-failed-1" });
      const failed = await resumeByConversation("Approve.");
      expect(failed.invocation.status).toBe("failed");
      expect(model.calls).toBe(1);

      // Before: the retry found the answered gate checkpoint in the failed run's history and was refused.
      const retried = await resumeByConversation("Retry.");
      expect(retried.invocation.output).not.toContain("was already resumed");
      expect(retried.invocation.status).toBe("succeeded");
      expect(model.calls).toBe(3);

      // The failed run's terminal checkpoint is now answered, and the succeeded run is not resumable.
      const again = await resumeByConversation("Retry again.");
      expect(again.invocation.status).toBe("failed");
      expect(again.invocation.output).toContain("was already resumed");
      expect(model.calls).toBe(3);
    } finally {
      await provider.close();
    }
  });

  describe("two providers on one file store", () => {
    const effectWorkflow: AgentWorkflow = {
      ...approvalWorkflow,
      id: "shared-store-effect",
      nodes: [
        ...approvalWorkflow.nodes.filter((node) => node.id !== "final"),
        { id: "effect", kind: "tool", config: { tool: "external_effect", arguments: {} } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.effect.content" } }
      ],
      edges: [
        { id: "input-gate", source: "input", target: "gate" },
        { id: "gate-effect", source: "gate", target: "effect" },
        { id: "effect-final", source: "effect", target: "final" }
      ]
    };

    /** Two handlers with separate in-memory state on one store file model two processes. */
    async function withTwoProviders(
      body: (ctx: {
        a: GraphProvider;
        b: GraphProvider;
        storePath: string;
        effects: string[];
        entered: Promise<void>;
        release: () => void;
      }) => Promise<void>
    ): Promise<void> {
      const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-shared-store-"));
      const storePath = path.join(dir, "runs.json");
      const effects: string[] = [];
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => { enter = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let firstCall = true;
      const start = () => startOmegaGraphWorkflowRuntimeProvider({
        id: "shared_store_runtime",
        workflow: effectWorkflow,
        workflowStore: new FileWorkflowRunStore(storePath),
        runtimeFactory: () => new OmegaRuntime({ tools: new ToolRegistry().register(defineTool({
          name: "external_effect", description: "Record a stand-in external effect.",
          inputSchema: { type: "object", properties: {} },
          async execute() {
            effects.push("sent");
            if (firstCall) {
              firstCall = false;
              enter();
              await gate;
            }
            return "sent";
          }
        })) })
      });
      const a = await start();
      const b = await start();
      try {
        await body({ a, b, storePath, effects, entered, release });
      } finally {
        release();
        await a.close();
        await b.close();
        await rm(dir, { recursive: true, force: true });
      }
    }

    it("resumes one checkpoint once across two providers on one store file", async () => {
      await withTwoProviders(async ({ a, b, storePath, effects, entered, release }) => {
        const first = await dispatchTo(a, {
          operation: "workflow_run", objective: "Wait for approval.", input: "packet", conversationId: "shared-store-1"
        });
        expect(first.invocation.status).toBe("waiting");
        await approveShipGate(a, { invocationId: first.invocation.id });
        const resume = {
          operation: "workflow_resume" as const,
          objective: "Approve.",
          metadata: { previousInvocationId: first.invocation.id, checkpointId: terminalCheckpointId(first.invocation) }
        };
        const pendingA = dispatchTo(a, resume);
        await entered;
        const onB = await dispatchTo(b, resume);
        expect(onB.invocation.status).toBe("failed");
        expect(onB.invocation.output).toMatch(/checkpoint \S+ of run \S+ was already resumed by invocation \S+, which is still running/);
        expect(effects).toEqual(["sent"]);
        release();
        expect((await pendingA).invocation.status).toBe("succeeded");
        expect((await new FileWorkflowRunStore(storePath).list()).map((record) => record.status)).toEqual(["waiting", "succeeded"]);
        const again = await dispatchTo(b, resume);
        expect(again.invocation.status).toBe("failed");
        expect(again.invocation.output).toContain("was already resumed by run ");
        expect(effects).toEqual(["sent"]);
      });
    });

    it("refuses an approval on a second provider while the first provider's resume is in flight", async () => {
      await withTwoProviders(async ({ a, b, effects, entered, release }) => {
        const first = await dispatchTo(a, {
          operation: "workflow_run", objective: "Wait for approval.", input: "packet", conversationId: "shared-store-2"
        });
        await approveShipGate(a, { invocationId: first.invocation.id });
        const pendingA = dispatchTo(a, {
          operation: "workflow_resume",
          objective: "Approve.",
          metadata: { previousInvocationId: first.invocation.id, checkpointId: terminalCheckpointId(first.invocation) }
        });
        await entered;
        await expect(approveShipGate(b, { invocationId: first.invocation.id })).rejects.toThrow(/was already resumed/);
        release();
        expect((await pendingA).invocation.status).toBe("succeeded");
        expect(effects).toEqual(["sent"]);
      });
    });
  });

  it("a conversation-only approval and resume on the other provider target the newest wait", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-graph-shared-conversation-"));
    const storePath = path.join(dir, "runs.json");
    const model = new CountingModel();
    const start = () => startOmegaGraphWorkflowRuntimeProvider({
      id: "shared_conversation_runtime",
      workflow: countingApprovalReviewWorkflow,
      workflowStore: new FileWorkflowRunStore(storePath),
      runtimeFactory: () => new OmegaRuntime({ providers: new ProviderRegistry().register(model) })
    });
    const a = await start();
    const b = await start();
    try {
      const first = await dispatchTo(a, {
        operation: "workflow_run", objective: "Run until the gate waits.", input: "release packet", conversationId: "shared-store-3"
      });
      const unanswered = await dispatchTo(b, {
        operation: "workflow_resume",
        objective: "Resume without a decision.",
        conversationId: "shared-store-3",
        metadata: { previousInvocationId: first.invocation.id, checkpointId: terminalCheckpointId(first.invocation) }
      });
      expect(unanswered.invocation.status).toBe("waiting");
      const recorded = await approveShipGate(a, { conversationId: "shared-store-3" });
      expect(recorded.checkpointId).toBe(terminalCheckpointId(unanswered.invocation));
      const approved = await dispatchTo(a, {
        operation: "workflow_resume", objective: "Approve the newest wait.", conversationId: "shared-store-3"
      });
      expect(approved.invocation.status).toBe("succeeded");
      expect(model.calls).toBe(2);
    } finally {
      await a.close();
      await b.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still resumes the newest waiting checkpoint when a resume stops at another approval (W-012)", async () => {
    const model = new CountingModel();
    const provider = await startOmegaGraphWorkflowRuntimeProvider({
      id: "graph_resume_again_runtime",
      workflow: countingApprovalReviewWorkflow,
      runtimeFactory: () => new OmegaRuntime({ providers: new ProviderRegistry().register(model) })
    });
    try {
      const first = await dispatchTo(provider, {
        operation: "workflow_run",
        objective: "Run until the gate waits.",
        input: "release packet",
        conversationId: "resume-again-1"
      });
      // Resumed without an approval decision: the gate waits again at a NEW checkpoint.
      const unanswered = await dispatchTo(provider, {
        operation: "workflow_resume",
        objective: "Resume without a decision.",
        conversationId: "resume-again-1",
        metadata: { previousInvocationId: first.invocation.id, checkpointId: terminalCheckpointId(first.invocation) }
      });
      expect(unanswered.invocation.status).toBe("waiting");
      expect(terminalCheckpointId(unanswered.invocation)).not.toBe(terminalCheckpointId(first.invocation));

      // The decision names the conversation, so it lands on the newest wait, not the first one.
      const recorded = await approveShipGate(provider, { conversationId: "resume-again-1" });
      expect(recorded.checkpointId).toBe(terminalCheckpointId(unanswered.invocation));
      const approved = await dispatchTo(provider, {
        operation: "workflow_resume",
        objective: "Approve the newest wait.",
        conversationId: "resume-again-1"
      });
      expect(approved.invocation.status).toBe("succeeded");
      expect(model.calls).toBe(2);
    } finally {
      await provider.close();
    }
  });

  it("passes the shared workflow provider conformance path with real graph execution", async () => {
    const result = await runOmegaGraphWorkflowRuntimeSmoke({
      id: "graph_workflow_runtime",
      workflow,
      agents: [analyst, reviewer]
    });

    expect(result.registryPayloadValidated).toBe(true);
    expect(result.readiness).toMatchObject({
      adapterId: "graph_workflow_runtime",
      status: "ready",
      ready: true
    });
    expect(result.lifecycle).toMatchObject({
      status: "promoted"
    });
    expect(result.invocation).toMatchObject({
      adapterId: "graph_workflow_runtime",
      operation: "workflow_run",
      status: "succeeded"
    });
    expect(result.invocation).toMatchObject({
      invocation: {
        metadata: {
          responseMetadata: {
            workflowId: "graph-review-flow",
            workflowStatus: "succeeded",
            stepCount: 4
          }
        }
      }
    });
    expect(JSON.stringify(result)).not.toContain("actual-secret-value");
  });

  it("turns graph provider execution into native runtime-session communication proof", async () => {
    const result = await runOmegaGraphWorkflowRuntimeSessionCommunicationSmoke({
      id: "graph_runtime_session_runtime",
      workflow,
      agents: [analyst, reviewer],
      conversationId: "graph-runtime-session-review",
      input: "ship omega with provider proof"
    });

    expect(result.registryPayloadValidated).toBe(true);
    expect(result.nativeRuntimeSession).toMatchObject({
      protocol: "omega-native-runtime-session/v0",
      sessionId: "graph-runtime-session-review",
      status: "succeeded",
      workflow: {
        runCount: 1,
        succeededRuns: 1
      },
      adapters: {
        invocationCount: 1,
        succeededInvocations: 1,
        adapterIds: ["graph_runtime_session_runtime"],
        operations: ["workflow_run"]
      },
      communication: expect.objectContaining({
        eventCount: expect.any(Number),
        messageCount: expect.any(Number),
        taskCount: expect.any(Number)
      })
    });
    const session = result.nativeRuntimeSession as {
      communication?: { eventCount?: number; messageCount?: number; taskCount?: number };
    };
    expect(session.communication?.eventCount).toBeGreaterThan(0);
    expect(session.communication?.messageCount).toBeGreaterThan(0);
    expect(session.communication?.taskCount).toBeGreaterThan(0);
    expect(result.communicationEval).toMatchObject({
      protocol: "omega-runtime-session-communication-eval/v0",
      sessionId: "graph-runtime-session-review",
      passed: true,
      workflowEvalResult: expect.objectContaining({
        metadata: expect.objectContaining({
          protocol: "omega-runtime-session-communication-eval/v0",
          sessionId: "graph-runtime-session-review",
          nativeRuntimeSessionId: expect.any(String)
        })
      })
    });
    expect(result.workflowEvalResult).toBe(result.communicationEval.workflowEvalResult);
    expect(JSON.stringify(result)).not.toMatch(/langgraph|deepagent|livekit/i);
  });

  it("passes shared checkpoint and resume conformance with real graph execution", async () => {
    const result = await runOmegaGraphWorkflowRuntimeResumeSmoke({
      id: "graph_approval_runtime",
      workflow: approvalWorkflow,
      input: "release packet",
      conversationId: "release-approval-conformance-1",
      resumeApprovals: [{ approvalId: "ship-gate", approved: true, approver: "release-manager", reason: "Release evidence is acceptable." }]
    });

    expect(result.registryPayloadValidated).toBe(true);
    expect(result.invocation).toMatchObject({
      invocation: {
        adapterId: "graph_approval_runtime",
        operation: "workflow_run",
        status: "waiting",
        metadata: {
          responseMetadata: {
            workflowId: "graph-approval-flow",
            workflowStatus: "waiting",
            terminalCheckpointPhase: "waiting",
            waitingNodeIds: ["gate"],
            resumeOperation: "workflow_resume"
          }
        }
      }
    });
    const checkpointId = (result.invocation as {
      invocation?: {
        id?: string;
        metadata?: {
          responseMetadata?: {
            terminalCheckpointId?: string;
          };
        };
      };
    }).invocation?.metadata?.responseMetadata?.terminalCheckpointId;
    const invocationId = (result.invocation as { invocation?: { id?: string } }).invocation?.id;
    expect(checkpointId).toBeTruthy();
    expect(invocationId).toBeTruthy();
    expect(result.poll).toMatchObject({
      invocation: {
        operation: "workflow_run",
        status: "waiting"
      }
    });
    expect(result.resume).toMatchObject({
      invocation: {
        adapterId: "graph_approval_runtime",
        operation: "workflow_resume",
        status: "succeeded",
        output: "true",
        metadata: {
          responseMetadata: {
            workflowId: "graph-approval-flow",
            workflowStatus: "succeeded",
            resumedFromInvocationId: invocationId,
            resumedFromCheckpointId: checkpointId
          }
        }
      }
    });
    expect(result.resumePoll).toMatchObject({
      invocation: {
        operation: "workflow_resume",
        status: "succeeded",
        output: "true"
      }
    });
  });

  it("packages graph provider admission with checkpoint resume as release evidence and proof receipt", async () => {
    const kit = await runOmegaGraphWorkflowRuntimeProviderKit({
      id: "graph_provider_kit_runtime",
      workflow: approvalWorkflow,
      input: "release packet",
      conversationId: "graph-provider-kit-release-approval",
      resumeApprovals: [{ approvalId: "ship-gate", approved: true, approver: "release-manager", reason: "Provider kit release evidence is acceptable." }],
      releaseEvidence: {
        metadata: { releaseLane: "workflow-graph-provider-ci" }
      },
      proofReceipt: {
        surface: "workflow-graph-provider-kit"
      },
      forbiddenSubstrings: ["actual-secret-value"]
    });

    expect(kit).toMatchObject({
      protocol: "omega-workflow-runtime-provider-conformance-kit/v0",
      adapterId: "graph_provider_kit_runtime",
      providerId: "workflow-graph-provider",
      status: "passed",
      ready: true,
      releaseEvidence: expect.objectContaining({
        kind: "workflow_runtime_provider_conformance",
        status: "passed",
        passed: true,
        metadata: expect.objectContaining({
          package: "@omega/workflow-graph-provider",
          adapterFamily: "workflow-graph-provider",
          releaseLane: "workflow-graph-provider-ci",
          registryPayloadValidated: true,
          invocationRecords: 4,
          invocationStatus: "waiting",
          pollStatus: "waiting",
          resumeStatus: "succeeded",
          resumePollStatus: "succeeded"
        })
      }),
      proofReceipt: expect.objectContaining({
        protocol: "omega-evidence-proof/v0",
        surface: "workflow-graph-provider-kit",
        subject: expect.objectContaining({
          kind: "workflow_runtime_provider_conformance",
          id: "graph_provider_kit_runtime"
        })
      }),
      summary: expect.objectContaining({
        ready: true,
        registryPayloadValidated: true,
        invocationRecords: 4,
        invocationStatus: "waiting",
        pollStatus: "waiting",
        resumeStatus: "succeeded",
        resumePollStatus: "succeeded",
        noSecretGate: "passed"
      })
    });
    expect(kit.report.gates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "resume_source_waiting", status: "passed" }),
      expect.objectContaining({ id: "resume_checkpoint_evidence", status: "passed" }),
      expect.objectContaining({ id: "resume_succeeded", status: "passed" }),
      expect.objectContaining({ id: "resume_poll_succeeded", status: "passed" })
    ]));
    expect(JSON.stringify(kit)).not.toMatch(/langgraph|deepagent|livekit|actual-secret-value/i);
  });

  it("can package native runtime-session communication proof inside graph provider admission", async () => {
    const kit = await runOmegaGraphWorkflowRuntimeProviderKit({
      id: "graph_provider_kit_session_runtime",
      workflow: approvalReviewWorkflow,
      agents: [analyst, reviewer],
      input: "release packet",
      conversationId: "graph-provider-kit-session-proof",
      resumeApprovals: [{ approvalId: "ship-gate", approved: true, approver: "release-manager", reason: "Provider kit session evidence is acceptable." }],
      runtimeSessionCommunicationProof: true,
      proofReceipt: {
        surface: "workflow-graph-provider-kit"
      },
      forbiddenSubstrings: ["actual-secret-value"]
    });

    expect(kit).toMatchObject({
      protocol: "omega-workflow-runtime-provider-conformance-kit/v0",
      status: "passed",
      ready: true,
      nativeRuntimeSession: expect.objectContaining({
        protocol: "omega-native-runtime-session/v0",
        sessionId: "graph-provider-kit-session-proof",
        workflow: expect.objectContaining({
          runCount: 2,
          succeededRuns: 1,
          waitingRuns: 1
        }),
        adapters: expect.objectContaining({
          invocationCount: 4,
          adapterIds: ["graph_provider_kit_session_runtime"],
          operations: expect.arrayContaining(["workflow_run", "workflow_resume"]),
          lineageFamilyCount: expect.any(Number),
          lineageEdgeCount: expect.any(Number),
          unresolvedChildInvocationRefs: []
        })
      }),
      communicationEval: expect.objectContaining({
        protocol: "omega-runtime-session-communication-eval/v0",
        sessionId: "graph-provider-kit-session-proof",
        passed: true,
        adapterLineageReady: true
      }),
      summary: expect.objectContaining({
        runtimeSessionCommunicationProof: expect.objectContaining({
          protocol: "omega-runtime-session-communication-eval/v0",
          passed: true,
          adapterLineageReady: true,
          workflowRuns: 2,
          runtimeAdapterInvocations: 4,
          unresolvedChildInvocationRefs: 0
        })
      }),
      releaseEvidence: expect.objectContaining({
        metadata: expect.objectContaining({
          runtimeSessionCommunicationProof: expect.objectContaining({
            passed: true,
            adapterLineageReady: true
          })
        })
      })
    });
    expect(kit.workflowEvalResult).toBe(kit.communicationEval?.workflowEvalResult);
    expect(kit.communicationEval?.summary.traceEvents).toBeGreaterThan(0);
    expect(JSON.stringify(kit)).not.toMatch(/langgraph|deepagent|livekit|actual-secret-value/i);
  });
});
