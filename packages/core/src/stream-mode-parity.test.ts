import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  agentStep, approvalStep, createOmega, createWorkflowCheckpointer, defineWorkflow, InMemoryTraceSink, inputStep, outputStep,
  streamWorkflow, subworkflowStep, toolStep, waitStep, workflowEdge, type AgentSpec, type AgentWorkflowCheckpoint, type ModelProvider
} from "./index.js";
import { planWorkflowFork } from "./workflow-fork.js";
import { InMemoryWorkflowRunStore, workflowRunCheckpoint } from "./workflow-runs.js";

function fixture() {
  const provider: ModelProvider = {
    id: "parity-fixture", supports: ["text"],
    async generate() { return { content: "scripted answer" }; },
    async *stream() {
      yield { kind: "model.stream.delta", content: "scripted answer" };
      yield { kind: "model.stream.completed", response: { content: "scripted answer" } };
    }
  };
  const worker: AgentSpec = {
    id: "worker", name: "Worker", instructions: "Answer.", model: provider.id, tools: [],
    sandbox: { mode: "none" }, learning: { mode: "off" }
  };
  return { worker, app: createOmega({ providers: [provider], agents: [worker], tools: [], trace: new InMemoryTraceSink() }) };
}
async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of stream) out.push(item);
  return out;
}
const approval = defineWorkflow({ name: "Approval", steps: [
  inputStep("input"), approvalStep("gate", { approvalId: "send-note", reason: "Send the note?" }), outputStep("done")
] });
const waiting = defineWorkflow({ name: "Waiting", steps: [
  inputStep("input"), waitStep("reply", { resumeKey: "reply-key", reason: "Waiting for a reply." }), outputStep("done")
] });
const plain = defineWorkflow({ name: "Plain", steps: [inputStep("input"), outputStep("done")] });
const interruptOf = (value: unknown, id: string) => ({ __interrupt__: [{ value, id }] });

describe("streamWorkflow __interrupt__ chunks", () => {
  it("an approval step in updates mode ends with an __interrupt__ chunk", async () => {
    const { app } = fixture();
    const chunks = await collect(streamWorkflow(app, approval, "draft", { streamMode: "updates" }));
    expect(chunks.at(-1)).toEqual(interruptOf("draft", "send-note"));
    expect(chunks.filter((chunk) => "__interrupt__" in chunk)).toHaveLength(1);
    // The finished node before the pause is still an ordinary update.
    expect(chunks.slice(0, -1)).toEqual([{ path: [], nodeId: "input", output: "draft" }]);
  });

  it("values mode ends with the same chunk, after the superstep values", async () => {
    const { app } = fixture();
    const chunks = await collect(streamWorkflow(app, approval, "draft", { streamMode: "values" }));
    expect(chunks.at(-1)).toEqual(interruptOf("draft", "send-note"));
    expect(chunks.slice(0, -1).length).toBeGreaterThan(0);
    expect(chunks.slice(0, -1).every((chunk) => "state" in chunk)).toBe(true);
  });

  it("a list of modes tags the chunk for updates and values only", async () => {
    const { app } = fixture();
    const chunks = await collect(streamWorkflow(app, approval, "draft", { streamMode: ["updates", "values", "tasks"] }));
    const interrupts = chunks.filter((chunk) => "__interrupt__" in (chunk.chunk as object));
    expect(interrupts.map((chunk) => chunk.mode).sort()).toEqual(["updates", "values"]);
    for (const chunk of interrupts) expect(chunk.chunk).toEqual(interruptOf("draft", "send-note"));
    expect(chunks.at(-1)?.mode === "updates" || chunks.at(-1)?.mode === "values").toBe(true);
  });

  it("a wait step names its resume key, and the other modes send no interrupt chunk", async () => {
    const { app } = fixture();
    const updates = await collect(streamWorkflow(app, waiting, "go", { streamMode: "updates" }));
    expect(updates.at(-1)).toEqual(interruptOf("go", "reply-key"));
    const tasks = await collect(streamWorkflow(app, waiting, "go", { streamMode: ["tasks", "checkpoints", "debug", "custom"] }));
    expect(tasks.some((chunk) => typeof chunk.chunk === "object" && chunk.chunk !== null && "__interrupt__" in chunk.chunk)).toBe(false);
  });

  it("a breakpoint pause gives the chunk, with the checkpoint id as its id and no value", async () => {
    const { app } = fixture();
    const ids: string[] = [];
    const chunks = await collect(streamWorkflow(app, plain, "go", {
      streamMode: "updates", breakpoints: { before: ["done"] },
      onEvent(event) { if (event.kind === "workflow.waiting" && event.checkpoint !== undefined) ids.push(event.checkpoint.id); }
    }));
    expect(ids).toHaveLength(1);
    expect(chunks.at(-1)).toEqual(interruptOf(null, ids[0]!));
  });

  it("a run that does not pause yields no interrupt chunk", async () => {
    const { app } = fixture();
    for (const streamMode of ["updates", "values"] as const) {
      const chunks = await collect(streamWorkflow(app, plain, "go", { streamMode }));
      expect(chunks.some((chunk) => "__interrupt__" in chunk)).toBe(false);
    }
  });

  it("a pause inside a subworkflow is sent once, from the parent's own step", async () => {
    const { app } = fixture();
    const parent = defineWorkflow({ name: "Parent", steps: [inputStep("input"), subworkflowStep("inner", approval), outputStep("done")] });
    const chunks = await collect(streamWorkflow(app, parent, "draft", { streamMode: "updates" }));
    expect(chunks.filter((chunk) => "__interrupt__" in chunk)).toHaveLength(1);
    // The parent lifts the child's approval under its own step, naming the id as the child path and the approval.
    expect(chunks.at(-1)).toEqual(interruptOf("draft", "inner/send-note"));
  });
});

describe("streamWorkflow __interrupt__ chunks: several pauses", () => {
  it("two approvals that pause together are listed in one chunk, once each", async () => {
    const { app } = fixture();
    const pair = defineWorkflow({
      name: "Pair",
      steps: [inputStep("input"), approvalStep("first", { approvalId: "first-ok" }), approvalStep("second", { approvalId: "second-ok" }), outputStep("done")],
      edges: [workflowEdge("input", "first"), workflowEdge("input", "second"), workflowEdge("first", "done"), workflowEdge("second", "done")]
    });
    const chunks = await collect(streamWorkflow(app, pair, "draft", { streamMode: "updates" }));
    const interrupts = chunks.filter((chunk) => "__interrupt__" in chunk);
    expect(interrupts).toHaveLength(1);
    expect((interrupts[0] as { __interrupt__: { id: string }[] }).__interrupt__.map((item) => item.id).sort()).toEqual(["first-ok", "second-ok"]);
  });

  it("a run that fails beside an approval sends no interrupt chunk", async () => {
    const { app } = fixture();
    const boom = { name: "boom", description: "Always fails.", inputSchema: { type: "object", properties: {} }, execute() { throw new Error("boom"); } };
    const mixed = defineWorkflow({
      name: "Mixed",
      steps: [inputStep("input"), approvalStep("gate", { approvalId: "gate-ok" }), toolStep("boom", boom, { arguments: {} }), outputStep("done")],
      edges: [workflowEdge("input", "gate"), workflowEdge("input", "boom"), workflowEdge("gate", "done"), workflowEdge("boom", "done")]
    });
    const events = await collect(streamWorkflow(app, mixed, "go", {}));
    const final = events.at(-1);
    expect(final?.channel === "final" && final.output.status).not.toBe("waiting");
    const chunks = await collect(streamWorkflow(app, mixed, "go", { streamMode: "updates" }));
    expect(chunks.some((chunk) => "__interrupt__" in chunk)).toBe(false);
  });

  it("subgraphs:false still sends a pause inside a child, once", async () => {
    const { app } = fixture();
    const parent = defineWorkflow({ name: "Parent", steps: [inputStep("input"), subworkflowStep("inner", approval), outputStep("done")] });
    for (const streamMode of ["updates", "values"] as const) {
      const chunks = await collect(streamWorkflow(app, parent, "draft", { streamMode, subgraphs: false }));
      expect(chunks.at(-1)).toEqual(interruptOf("draft", "inner/send-note"));
      expect(chunks.filter((chunk) => "__interrupt__" in chunk)).toHaveLength(1);
    }
  });
});

describe("streamWorkflow checkpoints chunks", () => {
  it("carry the id saved in the run store, with phase, next, completed and values", async () => {
    const { app } = fixture();
    const store = new InMemoryWorkflowRunStore();
    const checkpointer = createWorkflowCheckpointer({ store });
    const chunks = await collect(streamWorkflow(app, approval, "draft", { streamMode: "checkpoints", threadId: "thread-a", checkpointer }));
    expect(chunks.length).toBeGreaterThan(0);
    const [record] = await store.list();
    const saved = record!.run.checkpoints;
    for (const chunk of chunks) {
      const match = saved.find((checkpoint) => checkpoint.id === chunk.checkpointId);
      expect(match, `chunk id ${String(chunk.checkpointId)} is in the run store`).toBeDefined();
      expect(chunk).toMatchObject({
        superstep: match!.superstep, phase: match!.phase, next: match!.nextNodeIds, completed: match!.completedNodeIds,
        completedNodeIds: match!.completedNodeIds, nextNodeIds: match!.nextNodeIds
      });
      expect(chunk.values).toEqual(match!.state);
    }
    expect(chunks.map((chunk) => chunk.phase)).toContain("after_superstep");
  });

  it("an id from a chunk is accepted by checkpoint lookup, fork planning and resume", async () => {
    const { app } = fixture();
    const store = new InMemoryWorkflowRunStore();
    const checkpointer = createWorkflowCheckpointer({ store });
    const chunks = await collect(streamWorkflow(app, approval, "draft", { streamMode: "checkpoints", threadId: "thread-b", checkpointer }));
    const [record] = await store.list();
    const first = chunks[0]!;
    expect(workflowRunCheckpoint(record!, first.checkpointId).id).toBe(first.checkpointId);
    const plan = planWorkflowFork({
      source: { workflow: record!.workflow, input: record!.input, steps: record!.run.steps, checkpoints: record!.run.checkpoints },
      workflow: record!.workflow, checkpointId: first.checkpointId
    });
    expect(plan.fromCheckpointId).toBe(first.checkpointId);
    const resumed = await app.resumeWorkflow(approval, "draft", {
      checkpoint: workflowRunCheckpoint(record!, first.checkpointId) as AgentWorkflowCheckpoint,
      previousSteps: record!.run.steps, previousCheckpoints: record!.run.checkpoints
    });
    expect(resumed.status).toBe("waiting");
  });

  it("the chunk's next and completed are copies: changing them leaves the saved checkpoint alone", async () => {
    const { app } = fixture();
    const store = new InMemoryWorkflowRunStore();
    const checkpointer = createWorkflowCheckpointer({ store });
    const chunks = await collect(streamWorkflow(app, approval, "draft", { streamMode: "checkpoints", threadId: "thread-c", checkpointer }));
    for (const chunk of chunks) {
      expect(chunk.next).not.toBe(chunk.nextNodeIds);
      expect(chunk.completed).not.toBe(chunk.completedNodeIds);
      (chunk.next as string[]).push("injected"); (chunk.completed as string[]).push("injected");
    }
    const [record] = await store.list();
    expect(JSON.stringify(record!.run.checkpoints)).not.toContain("injected");
  });

  it("with checkpoints and debug listed together, only the checkpoints chunk has the extra fields", async () => {
    const { app } = fixture();
    const chunks = await collect(streamWorkflow(app, approval, "draft", { streamMode: ["checkpoints", "debug"] }));
    const debug = chunks.filter((chunk) => chunk.mode === "debug" && chunk.chunk.channel === "checkpoint");
    const checkpoints = chunks.filter((chunk) => chunk.mode === "checkpoints");
    expect(debug.length).toBeGreaterThan(0);
    for (const chunk of debug) expect(Object.keys(chunk.chunk).sort()).toEqual(["channel", "completedNodeIds", "nextNodeIds", "path", "superstep"]);
    for (const chunk of checkpoints) expect(Object.keys(chunk.chunk).sort()).toEqual(
      ["channel", "checkpointId", "completed", "completedNodeIds", "next", "nextNodeIds", "path", "phase", "superstep", "values"]);
  });

  it("debug and raw channel checkpoints keep their public fields", async () => {
    const { app } = fixture();
    const debug = await collect(streamWorkflow(app, plain, "go", { streamMode: "debug" }));
    const checkpoint = debug.find((chunk) => chunk.channel === "checkpoint");
    expect(checkpoint).toMatchObject({ channel: "checkpoint", path: [], superstep: 0 });
    const raw = await collect(streamWorkflow(app, plain, "go", { channels: ["checkpoint"] }));
    expect(Object.keys(raw[0] ?? {}).sort()).toEqual(["channel", "completedNodeIds", "nextNodeIds", "path", "superstep"]);
  });
});

describe("streamWorkflow subgraphs", () => {
  const leaf = defineWorkflow({ name: "Leaf", steps: [inputStep("input"), outputStep("output")] });
  const root = defineWorkflow({ name: "Root", steps: [inputStep("input"), subworkflowStep("inner", leaf), outputStep("output")] });

  it("subgraphs:false streams only the root's chunks in every mode", async () => {
    const { app } = fixture();
    for (const streamMode of ["updates", "values", "tasks", "checkpoints", "debug"] as const) {
      const chunks = await collect(streamWorkflow(app, root, "go", { streamMode, subgraphs: false }));
      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.every((chunk) => chunk.path.length === 0), streamMode).toBe(true);
    }
  });

  it("an omitted subgraphs, or an explicit true, still streams the nested chunks", async () => {
    const { app } = fixture();
    const omitted = await collect(streamWorkflow(app, root, "go", { streamMode: "updates" }));
    const explicit = await collect(streamWorkflow(app, root, "go", { streamMode: "updates", subgraphs: true }));
    for (const chunks of [omitted, explicit]) expect(chunks.some((chunk) => chunk.path.length > 0)).toBe(true);
  });

  it("an inherited subgraphs:false is ignored", async () => {
    const { app } = fixture();
    const options = Object.create({ subgraphs: false }) as Record<string, unknown>;
    options.streamMode = "updates";
    const chunks = await collect(streamWorkflow(app, root, "go", options as never));
    expect((chunks as { path: unknown[] }[]).some((chunk) => chunk.path.length > 0)).toBe(true);
  });

  it("a raw channels stream with subgraphs:false drops the child events", async () => {
    const { app } = fixture();
    const all = await collect(streamWorkflow(app, root, "go", {}));
    const root_only = await collect(streamWorkflow(app, root, "go", { subgraphs: false }));
    expect(all.some((event) => event.path.length > 0)).toBe(true);
    expect(root_only.length).toBeGreaterThan(0);
    expect(root_only.every((event) => event.path.length === 0)).toBe(true);
    expect(root_only.at(-1)?.channel).toBe("final");
  });

  it("the caller's onEvent still hears the run it asked about", async () => {
    const { app, worker } = fixture();
    const heard: string[] = [];
    const flow = defineWorkflow({ name: "Flow", steps: [inputStep("input"), agentStep("first", worker), outputStep("output")] });
    await collect(streamWorkflow(app, flow, "go", { subgraphs: false, onEvent(event) { heard.push(event.kind); } }));
    expect(heard).toContain("workflow.finished");
  });
});

describe("field names match the deployed streams", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  const frames = read("../../studio/src/stream/modes/frames.ts");
  const client = read("../../sdk/src/remote/runs-langgraph.ts");
  const table: [string, string, readonly string[]][] = [
    ["checkpoints chunk", "frames.ts", ["checkpointId", "phase", "superstep", "next:", "completed:", "values:"]],
    ["__interrupt__ chunk", "runs-langgraph.ts", ["__interrupt__", "value", "id"]]
  ];
  it.each(table)("%s uses the names in %s", async (_label, file, names) => {
    const source = file === "frames.ts" ? frames : client;
    for (const name of names) expect(source).toContain(name);
    const { app } = fixture();
    const [checkpoint] = await collect(streamWorkflow(app, plain, "go", { streamMode: "checkpoints" }));
    const [interrupt] = (await collect(streamWorkflow(app, approval, "go", { streamMode: "updates" }))).filter((chunk) => "__interrupt__" in chunk);
    if (file === "frames.ts") for (const name of ["checkpointId", "phase", "superstep", "next", "completed", "values"]) expect(checkpoint).toHaveProperty(name);
    else expect(Object.keys(interrupt as object)).toEqual(["__interrupt__"]);
    if (file !== "frames.ts") expect(Object.keys((interrupt as { __interrupt__: object[] }).__interrupt__[0]!).sort()).toEqual(["id", "value"]);
  });
});
