// A resume refuses a graph that changed since its checkpoint (graph fingerprint, default ON). Deterministic fixtures:
// tool steps with counters and an approval gate; no model, no network.
import { describe, expect, it, vi } from "vitest";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  approvalStep,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  planWorkflowFork,
  subworkflowStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput
} from "./index.js";

interface FingerprintApi {
  readonly workflowGraphFingerprint: (workflow: AgentWorkflow) => string | undefined;
  readonly WorkflowGraphChangedError: new (...args: never[]) => Error & {
    readonly code: string;
    readonly checkpointId: string;
    readonly checkpointFingerprint: string | undefined;
    readonly workflowFingerprint: string | undefined;
  };
}
const api = () => import(/* @vite-ignore */ "./workflow-graph-fingerprint.js").catch(() => ({}));
async function fingerprints(): Promise<FingerprintApi> {
  const loaded = await api() as Partial<FingerprintApi>;
  expect(typeof loaded.workflowGraphFingerprint).toBe("function");
  expect(typeof loaded.WorkflowGraphChangedError).toBe("function");
  return loaded as FingerprintApi;
}

type ResumeOptions = Parameters<AgentWorkflowRunner["resume"]>[2];
const options = (checkpoint: AgentWorkflowCheckpoint, extra: Record<string, unknown> = {}) => ({ checkpoint, ...extra }) as unknown as ResumeOptions;
const fingerprintOf = (checkpoint: unknown) => (checkpoint as { readonly graphFingerprint?: string }).graphFingerprint;
const APPROVE = { workflowApprovals: { release: { approved: true } } };
const CHANGED = "The workflow graph changed since this checkpoint was written. Resume with allowGraphChange: true to run it under the new graph.";
const UNFINGERPRINTED = "This workflow checkpoint has no graph fingerprint. Resume with allowUnfingerprintedCheckpoint: true to accept it unchecked.";
const LEGACY_WARNING = "A workflow checkpoint without a graph fingerprint was resumed; changes to the graph since it was written are not checked.";

type Variant = "v1" | "kind" | "config" | "retarget" | "renamed";

function harness() {
  const counts = { review: 0, ship: 0, alt: 0, tick: 0 };
  const reviewTool = tool({
    name: "review_tool", description: "Review a topic.", inputSchema: { topic: "string" },
    execute: ({ topic }: { topic: string }) => { counts.review += 1; return { topic }; }
  });
  const shipTool = tool({
    name: "ship_tool", description: "Ship a topic.", inputSchema: { topic: "string" },
    execute: ({ topic }: { topic: string }) => { counts.ship += 1; return { shipped: topic }; }
  });
  const altTool = tool({
    name: "alt_tool", description: "Ship elsewhere.", inputSchema: { topic: "string" },
    execute: ({ topic }: { topic: string }) => { counts.alt += 1; return { alt: topic }; }
  });
  const tickTool = tool({
    name: "tick", description: "One loop pass.", inputSchema: {},
    execute: () => { counts.tick += 1; return { done: false }; }
  });
  const runtime = new OmegaRuntime();
  for (const item of [reviewTool, shipTool, altTool, tickTool]) runtime.tools.register(item);
  const runner = new AgentWorkflowRunner({ runtime });

  // input -> review (tool) -> gate (approval "release") -> ship (tool) -> final, with fixed edge ids.
  function flow(variant: Variant = "v1") {
    const review = variant === "kind"
      ? approvalStep("review", { approvalId: "review-ok" })
      : toolStep("review", reviewTool, { arguments: { topic: variant === "config" ? "b" : "a" } });
    const retarget = variant === "retarget";
    return defineWorkflow({
      id: "release-flow",
      name: variant === "renamed" ? "Release flow, renamed" : "Release flow",
      ...(variant === "renamed" ? { version: "2", description: "A new description." } : {}),
      steps: [
        inputStep(),
        review,
        approvalStep("gate", { approvalId: "release", reason: "Approve the release." }),
        toolStep("ship", shipTool, { arguments: { topic: "a" } }),
        ...(retarget ? [toolStep("alt", altTool, { arguments: { topic: "a" } })] : []),
        outputStep("final")
      ],
      outputNodeId: "final",
      edges: [
        workflowEdge("input", "review", { id: "e1" }),
        workflowEdge("review", "gate", { id: "e2" }),
        workflowEdge("gate", retarget ? "alt" : "ship", { id: "e3" }),
        workflowEdge(retarget ? "alt" : "ship", "final", { id: "e4" }),
        ...(retarget ? [workflowEdge("ship", "final", { id: "e5" })] : [])
      ]
    });
  }

  async function parked(variant: Variant = "v1") {
    const run = await runner.run(flow(variant).workflow, { input: "go" });
    expect(run.status).toBe("waiting");
    expect(counts.review).toBeGreaterThan(0);
    return { run, checkpoint: run.checkpoints.at(-1)! };
  }

  const settle = (promise: Promise<AgentWorkflowRunOutput>) => promise.then(() => undefined, (error: unknown) => error as Error & { code?: string });
  return { counts, runner, runtime, flow, parked, settle, tools: { reviewTool, shipTool, altTool } };
}

describe("a workflow graph fingerprint", () => {
  it("every checkpoint a run writes carries one graphFingerprint and an unchanged graph resumes", async () => {
    const { workflowGraphFingerprint } = await fingerprints();
    const h = harness();
    const v1 = h.flow().workflow;
    const { run, checkpoint } = await h.parked();
    const expected = workflowGraphFingerprint(v1);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    expect(run.checkpoints.length).toBeGreaterThan(1);
    for (const item of run.checkpoints) expect(fingerprintOf(item)).toBe(expected);

    const done = await h.runner.resume(v1, { input: "go", metadata: APPROVE }, { checkpoint });
    expect(done.status).toBe("succeeded");
    expect(h.counts.ship).toBe(1);
    for (const item of done.checkpoints) expect(fingerprintOf(item)).toBe(expected);
  });

  it("a step that keeps its id but changes kind is refused with workflow_graph_changed and runs nothing", async () => {
    const { workflowGraphFingerprint, WorkflowGraphChangedError } = await fingerprints();
    const h = harness();
    const { checkpoint } = await h.parked();
    const reviewed = h.counts.review;
    const v2 = h.flow("kind").workflow;
    const error = await h.settle(h.runner.resume(v2, { input: "go", metadata: APPROVE }, { checkpoint }));
    expect(error).toBeInstanceOf(WorkflowGraphChangedError);
    expect(error).toMatchObject({
      name: "WorkflowGraphChangedError",
      code: "workflow_graph_changed",
      checkpointId: checkpoint.id,
      checkpointFingerprint: workflowGraphFingerprint(h.flow().workflow),
      workflowFingerprint: workflowGraphFingerprint(v2)
    });
    expect(error!.message).toBe(CHANGED);
    expect(error!.message).not.toContain("review");
    expect(h.counts.ship).toBe(0);
    expect(h.counts.review).toBe(reviewed);
  });

  it("a changed step config or a retargeted edge with the same id is refused", async () => {
    await fingerprints();
    const h = harness();
    const { checkpoint } = await h.parked();
    for (const variant of ["config", "retarget"] as const) {
      const error = await h.settle(h.runner.resume(h.flow(variant).workflow, { input: "go", metadata: APPROVE }, { checkpoint }));
      expect(error, variant).toMatchObject({ code: "workflow_graph_changed", checkpointId: checkpoint.id });
    }
    expect(h.counts.ship).toBe(0);
    expect(h.counts.alt).toBe(0);
  });

  it("allowGraphChange: true resumes under the changed graph and stamps the new fingerprint; a non-boolean throws TypeError", async () => {
    const { workflowGraphFingerprint } = await fingerprints();
    const h = harness();
    const { checkpoint } = await h.parked();
    const v2 = h.flow("config").workflow;
    expect(workflowGraphFingerprint(v2)).not.toBe(workflowGraphFingerprint(h.flow().workflow));
    const reviewed = h.counts.review;

    const bad = await h.settle(h.runner.resume(v2, { input: "go", metadata: APPROVE }, options(checkpoint, { allowGraphChange: "yes" })));
    expect(bad).toBeInstanceOf(TypeError);
    expect(bad!.message).toBe("AgentWorkflowRunner.resume: allowGraphChange must be true or false.");
    expect(h.counts.ship).toBe(0);

    const off = await h.settle(h.runner.resume(v2, { input: "go", metadata: APPROVE }, options(checkpoint, { allowGraphChange: false })));
    expect(off).toMatchObject({ code: "workflow_graph_changed" });

    const done = await h.runner.resume(v2, { input: "go", metadata: APPROVE }, options(checkpoint, { allowGraphChange: true }));
    expect(done.status).toBe("succeeded");
    expect(h.counts.ship).toBe(1);
    expect(h.counts.review).toBe(reviewed); // finished steps are not re-run
    for (const item of done.checkpoints.filter((entry) => entry.id !== checkpoint.id)) {
      expect(fingerprintOf(item)).toBe(workflowGraphFingerprint(v2));
    }
  });

  it("a checkpoint without graphFingerprint is refused unless allowUnfingerprintedCheckpoint is true, which warns on every resume", async () => {
    await fingerprints();
    const h = harness();
    const { checkpoint } = await h.parked();
    expect(fingerprintOf(checkpoint)).toMatch(/^[0-9a-f]{64}$/);
    const { graphFingerprint: _stamp, ...rest } = checkpoint as AgentWorkflowCheckpoint & { graphFingerprint?: string };
    const legacy: AgentWorkflowCheckpoint = rest;
    const v1 = h.flow().workflow;

    const refused = await h.settle(h.runner.resume(v1, { input: "go", metadata: APPROVE }, { checkpoint: legacy }));
    expect(refused).toMatchObject({ code: "workflow_graph_unfingerprinted", checkpointId: legacy.id });
    expect(refused!.message).toBe(UNFINGERPRINTED);
    expect(h.counts.ship).toBe(0);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      for (let index = 0; index < 2; index += 1) {
        const done = await h.runner.resume(v1, { input: "go", metadata: APPROVE }, options(legacy, { allowUnfingerprintedCheckpoint: true }));
        expect(done.status).toBe("succeeded");
      }
      expect(warn.mock.calls.filter((call) => call[0] === LEGACY_WARNING)).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
    expect(h.counts.ship).toBe(2);
  });

  it("raising loop.maxPasses or editing name, version, description, labels or metadata keeps the fingerprint", async () => {
    const { workflowGraphFingerprint } = await fingerprints();
    const h = harness();
    const v1 = h.flow().workflow;
    expect(workflowGraphFingerprint(h.flow("renamed").workflow)).toBe(workflowGraphFingerprint(v1));
    expect(workflowGraphFingerprint(h.flow().workflow)).toBe(workflowGraphFingerprint(v1));
    expect(workflowGraphFingerprint(JSON.parse(JSON.stringify(v1)) as AgentWorkflow)).toBe(workflowGraphFingerprint(v1));
    const labelled: AgentWorkflow = {
      ...v1,
      metadata: { owner: "someone" },
      nodes: v1.nodes.map((node) => ({ ...node, label: `${node.id} label`, description: "text" })),
      edges: v1.edges.map((edge) => ({ ...edge, label: `${edge.id} label` }))
    };
    expect(workflowGraphFingerprint(labelled)).toBe(workflowGraphFingerprint(v1));
    expect(workflowGraphFingerprint(h.flow("config").workflow)).not.toBe(workflowGraphFingerprint(v1));

    // A resume under the renamed graph is not a graph change.
    const { checkpoint } = await h.parked();
    const renamed = await h.runner.resume(h.flow("renamed").workflow, { input: "go", metadata: APPROVE }, { checkpoint });
    expect(renamed.status).toBe("succeeded");

    // Raising loop.maxPasses is a supported resume: it changes only the pass bound, and the extra pass is counted.
    const loop = (maxPasses: number): AgentWorkflow => ({
      id: "tick-loop",
      name: "Tick loop",
      entryNodeIds: ["input"],
      outputNodeId: "out",
      nodes: [
        { id: "input", kind: "input" },
        { id: "body", kind: "tool", config: { tool: "tick", arguments: {} } },
        { id: "out", kind: "output" }
      ],
      edges: [
        { id: "i-b", source: "input", target: "body" },
        { id: "again", source: "body", target: "body", loop: { until: { path: "output.result.done", equals: true }, maxPasses } },
        { id: "b-o", source: "body", target: "out", kind: "fallback" }
      ]
    });
    expect(workflowGraphFingerprint(loop(3))).toBe(workflowGraphFingerprint(loop(2)));
    const first = await h.runner.run(loop(2), { input: "go" });
    expect(first.status).toBe("succeeded");
    const midLoop = first.checkpoints.find((item) => item.phase === "after_superstep" && item.nextNodeIds.includes("body") && item.state.loops !== undefined)!;
    expect(midLoop).toBeDefined();
    h.counts.tick = 0;
    const same = await h.runner.resume(loop(2), { input: "go" }, { checkpoint: midLoop });
    const sameTicks = h.counts.tick;
    h.counts.tick = 0;
    const raised = await h.runner.resume(loop(3), { input: "go" }, { checkpoint: midLoop });
    expect(raised.status).toBe("succeeded");
    expect(h.counts.tick).toBe(sameTicks + 1);
    expect(raised.supersteps).toBe(same.supersteps + 1);
    expect(raised.steps.filter((step) => step.nodeId === "body").length).toBe(same.steps.filter((step) => step.nodeId === "body").length + 1);
  });

  it("a changed child workflow inside a workflow step is refused at the parent and resumes with allowGraphChange", async () => {
    const { workflowGraphFingerprint } = await fingerprints();
    const h = harness();
    const child = (topic: string) => defineWorkflow({
      id: "child-flow",
      name: "Child flow",
      steps: [inputStep(), toolStep("prep", h.tools.reviewTool, { arguments: { topic } }), approvalStep("gate", { approvalId: "release" }), outputStep("final")]
    });
    const parent = (topic: string) => defineWorkflow({
      id: "parent-flow",
      name: "Parent flow",
      steps: [inputStep(), subworkflowStep("inner", child(topic)), outputStep("final")]
    }).workflow;
    const v1 = parent("a");
    const v2 = parent("b");
    expect(workflowGraphFingerprint(v2)).not.toBe(workflowGraphFingerprint(v1));
    const run = await h.runner.run(v1, { input: "go" });
    expect(run.status).toBe("waiting");
    const checkpoint = run.checkpoints.at(-1)!;

    const approve = { workflowApprovals: { "inner/release": { approved: true } } };
    const error = await h.settle(h.runner.resume(v2, { input: "go", metadata: approve }, { checkpoint }));
    expect(error).toMatchObject({ code: "workflow_graph_changed", checkpointId: checkpoint.id });

    const done = await h.runner.resume(v2, { input: "go", metadata: approve }, options(checkpoint, { allowGraphChange: true }));
    expect(done.status).toBe("succeeded");
  });

  it("a fork plan from an edited graph carries the edited graph's fingerprint and resumes", async () => {
    const { workflowGraphFingerprint } = await fingerprints();
    const h = harness();
    const v1 = h.flow().workflow;
    const edited = h.flow("config").workflow;
    const { run } = await h.parked();
    const at = run.checkpoints.find((item) => item.phase === "after_superstep")!;
    const plan = planWorkflowFork({
      source: { workflow: v1, input: { input: "go" }, steps: run.steps, checkpoints: run.checkpoints },
      workflow: edited,
      checkpointId: at.id,
      allowGraphChange: true
    });
    expect(fingerprintOf(plan.checkpoint)).toBe(workflowGraphFingerprint(edited));
    expect(fingerprintOf(at)).toBe(workflowGraphFingerprint(v1)); // the parent checkpoint is not mutated
    const done = await h.runner.resume(edited, { ...plan.input, metadata: APPROVE }, {
      checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints
    });
    expect(done.status).toBe("succeeded");
  });

  it("app.resumeWorkflow refuses a changed graph and forwards allowGraphChange", async () => {
    await fingerprints();
    const h = harness();
    const app = createOmega();
    const waiting = await app.runWorkflow(h.flow(), "go");
    expect(waiting.status).toBe("waiting");
    const checkpoint = waiting.checkpoints.at(-1)!;
    const v2 = h.flow("config");

    const error = await h.settle(app.resumeWorkflow(v2, "go", { checkpoint, metadata: APPROVE }));
    expect(error).toMatchObject({ code: "workflow_graph_changed", checkpointId: checkpoint.id });

    const bad = await h.settle(app.resumeWorkflow(v2, "go", { checkpoint, metadata: APPROVE, allowGraphChange: "yes" } as never));
    expect(bad).toBeInstanceOf(TypeError);

    const done = await app.resumeWorkflow(v2, "go", { checkpoint, metadata: APPROVE, allowGraphChange: true } as never);
    expect(done.status).toBe("succeeded");
  });

  it("app.resumeWorkflow rejects a non-boolean switch with its own name before it registers any workflow tool", async () => {
    await fingerprints();
    const h = harness();
    const waiting = await createOmega().runWorkflow(h.flow(), "go");
    const checkpoint = waiting.checkpoints.at(-1)!;
    for (const name of ["allowGraphChange", "allowUnfingerprintedCheckpoint"] as const) {
      const fresh = createOmega();
      const bad = await h.settle(fresh.resumeWorkflow(h.flow(), "go", { checkpoint, metadata: APPROVE, [name]: "yes" } as never));
      expect(bad).toBeInstanceOf(TypeError);
      expect(bad!.message).toBe(`OmegaApp.resumeWorkflow: ${name} must be true or false.`);
      expect(bad!.message).not.toContain("yes");
      expect(fresh.runtime.tools.get("ship_tool")).toBeUndefined();
    }
    expect(h.counts.ship).toBe(0);
  });
});

// Thread runs (workflow-thread-checkpointer.ts): the next run on a finished thread starts from a seed checkpoint built
// in the same call, stamped with the live graph's fingerprint. That seed resumed under a changed graph is refused, and
// so is a waiting run of the thread. Through app.runWorkflow, a finished thread under an edited graph is not refused: it
// starts a new run from a fresh seed stamped for the new graph.
describe("workflow graph fingerprint on thread runs", () => {
  it("the seed checkpoint of a new run on a finished thread carries the live graph's fingerprint, and is refused under a changed graph", async () => {
    const { workflowGraphFingerprint } = await fingerprints();
    const { createWorkflowCheckpointer } = await import("./workflow-thread-checkpointer.js");
    const { InMemoryWorkflowRunStore } = await import("./workflow-runs.js");
    const words: string[] = [];
    const note = tool({ returnsCommand: true,
      name: "thread_note", description: "Add a word to the notes.", inputSchema: { word: "string" },
      execute: ({ word }: { word: string }) => { words.push(word); return { omegaCommand: { update: { items: [word] } } }; }
    });
    const graph: AgentWorkflow = {
      id: "thread-notes", name: "Thread notes", entryNodeIds: ["input"], outputNodeId: "final",
      state: { channels: { items: { reducer: "append" } } },
      nodes: [
        { id: "input", kind: "input" },
        { id: "note", kind: "tool", config: { tool: "thread_note", arguments: { word: "{{input.word}}" } } },
        { id: "final", kind: "output", config: { inputFrom: "state" } }
      ],
      edges: [
        { id: "input-note", source: "input", target: "note" },
        { id: "note-final", source: "note", target: "final" }
      ]
    };
    const app = createOmega({ tools: [note] });
    const checkpointer = createWorkflowCheckpointer({ store: new InMemoryWorkflowRunStore() });
    const resume = vi.spyOn(AgentWorkflowRunner.prototype, "resume");
    try {
      const first = await app.runWorkflow(graph, { word: "a" }, { threadId: "t1", checkpointer });
      expect(first.status).toBe("succeeded");
      expect(resume).not.toHaveBeenCalled();
      const second = await app.runWorkflow(graph, { word: "b" }, { threadId: "t1", checkpointer });
      expect(second.status).toBe("succeeded");
      expect(second.output).toEqual({ items: ["a", "b"] });
      expect(words).toEqual(["a", "b"]);
      expect(resume).toHaveBeenCalledTimes(1);
      const [live, , seedOptions] = resume.mock.calls[0]!;
      const seed = seedOptions.checkpoint;
      expect(seed).toMatchObject({ superstep: -1, completedNodeIds: [] });
      const stamp = workflowGraphFingerprint(live);
      expect(typeof stamp).toBe("string");
      expect(fingerprintOf(seed)).toBe(stamp);
      expect(second.checkpoints.length).toBeGreaterThan(0);
      for (const checkpoint of second.checkpoints) expect(fingerprintOf(checkpoint)).toBe(stamp);

      // The same seed under a graph whose step config changed is refused before any step runs.
      const changed: AgentWorkflow = { ...live, nodes: live.nodes.map((node) => node.id === "note"
        ? { ...node, config: { tool: "thread_note", arguments: { word: "{{input.other}}" } } }
        : node) };
      expect(workflowGraphFingerprint(changed)).not.toBe(stamp);
      resume.mockRestore();
      const refused = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(changed, { input: { word: "c" } }, { checkpoint: seed })
        .then(() => undefined, (error: unknown) => error as Error & { code?: string; checkpointId?: string });
      expect(refused).toBeInstanceOf(Error);
      expect(refused).toMatchObject({ code: "workflow_graph_changed", checkpointId: seed.id });
      expect(refused!.message).toBe(CHANGED);
      expect(words).toEqual(["a", "b"]);
    } finally {
      resume.mockRestore();
    }
  });

  it("a waiting run on a thread is refused under a changed graph and still resumes under its own graph", async () => {
    await fingerprints();
    const { createWorkflowCheckpointer } = await import("./workflow-thread-checkpointer.js");
    const { InMemoryWorkflowRunStore } = await import("./workflow-runs.js");
    const { waitStep } = await import("./framework.js");
    const ask = (reason: string) => defineWorkflow({
      id: "thread-ask", name: "Thread ask", outputNodeId: "final",
      steps: [inputStep(), waitStep("reply", { reason }), outputStep("final", { inputFrom: "nodes.reply.value" })]
    });
    const original = ask("Waiting for a reply.");
    const edited = ask("Waiting for another reply.");
    const app = createOmega();
    const checkpointer = createWorkflowCheckpointer({ store: new InMemoryWorkflowRunStore() });
    const waiting = await app.runWorkflow(original, { ticket: "T-1" }, { threadId: "t1", checkpointer });
    expect(waiting.status).toBe("waiting");

    const refused = await app.runWorkflow(edited, "yes", { threadId: "t1", checkpointer })
      .then(() => undefined, (error: unknown) => error as Error & { code?: string });
    expect(refused).toMatchObject({ code: "workflow_graph_changed" });
    expect(refused!.message).toBe(CHANGED);

    const done = await app.runWorkflow(original, "yes", { threadId: "t1", checkpointer });
    expect(done.status).toBe("succeeded");
    expect(done.id).toBe(waiting.id);
    expect(done.output).toBe("yes");
  });
});
