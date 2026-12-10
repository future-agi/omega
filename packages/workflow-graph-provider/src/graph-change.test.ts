// The graph provider refuses a resume whose workflow changed since the checkpoint, and takes allowGraphChange.
// Deterministic fixture: one tool step with a counter, one approval gate; no model, no network.
import { describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, tool, type AgentWorkflow } from "@omega/core";
import { createOmegaGraphWorkflowRuntimeHandler } from "./index.js";

const core = () => import(/* @vite-ignore */ "@omega/core") as Promise<{ readonly workflowGraphFingerprint?: unknown }>;
const CHANGED = "The workflow graph changed since this checkpoint was written. Resume with allowGraphChange: true to run it under the new graph.";
const UNFINGERPRINTED = "This workflow checkpoint has no graph fingerprint. Resume with allowUnfingerprintedCheckpoint: true to accept it unchecked.";
const LEGACY_WARNING = "A workflow checkpoint without a graph fingerprint was resumed; changes to the graph since it was written are not checked.";

const graph = (topic: string): AgentWorkflow => ({
  id: "graph-change",
  name: "Graph change",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "review", kind: "tool", config: { tool: "review_tool", arguments: { topic } } },
    { id: "gate", kind: "approval", config: { approvalId: "ship", reason: "Review release." } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.gate.approved" } }
  ],
  edges: [
    { id: "e1", source: "input", target: "review" },
    { id: "e2", source: "review", target: "gate" },
    { id: "e3", source: "gate", target: "final" }
  ]
});

type GraphJob = Parameters<ReturnType<typeof createOmegaGraphWorkflowRuntimeHandler>>[0];
const job = (id: string, operation: "workflow_run" | "workflow_resume", extra: Partial<GraphJob> = {}): GraphJob => ({
  id, adapterId: "graph", operation, objective: "ship", input: "fixture", conversationId: "release", ...extra
});

describe("the graph provider and a changed workflow", () => {
  it("the graph provider refuses a resume after its workflow changed, keeps the checkpoint, and resumes it with allowGraphChange", async () => {
    expect(typeof (await core()).workflowGraphFingerprint).toBe("function");
    let reviews = 0;
    const runtime = new OmegaRuntime();
    runtime.tools.register(tool({
      name: "review_tool", description: "Review a topic.", inputSchema: { topic: "string" },
      execute: ({ topic }: { topic: string }) => { reviews += 1; return { topic }; }
    }));
    const store = new InMemoryWorkflowRunStore();

    const v1 = createOmegaGraphWorkflowRuntimeHandler({ workflow: graph("a"), runtime, workflowStore: store });
    const first = await v1(job("first", "workflow_run"));
    expect(first.status).toBe("waiting");
    await v1.approve({ invocationId: "first", approvalId: "ship", approved: true, approver: "reviewer" });
    expect(reviews).toBe(1);

    const v2 = createOmegaGraphWorkflowRuntimeHandler({ workflow: graph("b"), runtime, workflowStore: store });
    const refused = await v2(job("second", "workflow_resume", { parentInvocationId: "first" }));
    expect(refused).toMatchObject({ status: "failed", output: CHANGED });
    expect(reviews).toBe(1);

    // The refusal released the checkpoint: the same waiting run resumes under the opt-in.
    const allowed = createOmegaGraphWorkflowRuntimeHandler({ workflow: graph("b"), runtime, workflowStore: store, allowGraphChange: true });
    const resumed = await allowed(job("third", "workflow_resume", { parentInvocationId: "first" }));
    expect(resumed).toMatchObject({ status: "succeeded", output: "true" });
    expect(reviews).toBe(1);

    expect(() => createOmegaGraphWorkflowRuntimeHandler({ workflow: graph("a"), runtime, allowGraphChange: 1 as never }))
      .toThrow(new TypeError("createOmegaGraphWorkflowRuntimeHandler: allowGraphChange must be true or false."));
  });

  it("the graph provider refuses a checkpoint without a graph fingerprint by default and resumes it with allowUnfingerprintedCheckpoint, warning once", async () => {
    let reviews = 0;
    const runtime = new OmegaRuntime();
    runtime.tools.register(tool({
      name: "review_tool", description: "Review a topic.", inputSchema: { topic: "string" },
      execute: ({ topic }: { topic: string }) => { reviews += 1; return { topic }; }
    }));
    // A store that reads back every checkpoint without its graphFingerprint, as one written before fingerprints.
    class LegacyStore extends InMemoryWorkflowRunStore {
      override async list(...args: Parameters<InMemoryWorkflowRunStore["list"]>) {
        return (await super.list(...args)).map((record) => ({
          ...record,
          run: { ...record.run, checkpoints: record.run.checkpoints.map(({ graphFingerprint: _stamp, ...rest }) => rest) }
        }));
      }
    }
    const store = new LegacyStore();
    const v1 = createOmegaGraphWorkflowRuntimeHandler({ workflow: graph("a"), runtime, workflowStore: store });
    expect((await v1(job("first", "workflow_run"))).status).toBe("waiting");
    await v1.approve({ invocationId: "first", approvalId: "ship", approved: true, approver: "reviewer" });

    const strict = createOmegaGraphWorkflowRuntimeHandler({ workflow: graph("a"), runtime, workflowStore: store });
    const refused = await strict(job("second", "workflow_resume", { parentInvocationId: "first" }));
    expect(refused).toMatchObject({ status: "failed", output: UNFINGERPRINTED });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const allowed = createOmegaGraphWorkflowRuntimeHandler({ workflow: graph("a"), runtime, workflowStore: store, allowUnfingerprintedCheckpoint: true });
      const resumed = await allowed(job("third", "workflow_resume", { parentInvocationId: "first" }));
      expect(resumed).toMatchObject({ status: "succeeded", output: "true" });
      expect(warn.mock.calls.filter((call) => call[0] === LEGACY_WARNING)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
    expect(reviews).toBe(1);

    expect(() => createOmegaGraphWorkflowRuntimeHandler({ workflow: graph("a"), runtime, allowUnfingerprintedCheckpoint: "yes" as never }))
      .toThrow(new TypeError("createOmegaGraphWorkflowRuntimeHandler: allowUnfingerprintedCheckpoint must be true or false."));
  });
});
