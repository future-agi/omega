import { describe, expect, expectTypeOf, it } from "vitest";
import {
  agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, reportToolProgress, streamWorkflow,
  subworkflowStep, toolStep, type AgentSpec, type ModelProvider, type StreamModeChunks, type ToolDefinition
} from "./index.js";

function fixture() {
  const provider: ModelProvider = {
    id: "modes-fixture", supports: ["text"],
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
const three = (worker: AgentSpec) => defineWorkflow({ name: "Three", steps: [
  inputStep("input"), agentStep("first", worker), agentStep("second", worker), outputStep("output")
] });

describe("streamWorkflow streamMode", () => {
  it("updates yields one nodeId/output per completed node in order", async () => {
    const { app, worker } = fixture();
    const chunks = await collect(streamWorkflow(app, three(worker), "go", { streamMode: "updates" }));
    expect(chunks.map((chunk) => chunk.nodeId)).toEqual(["input", "first", "second", "output"]);
    expect(chunks.every((chunk) => chunk.path.length === 0 && "output" in chunk)).toBe(true);
  });

  it("values yields the committed state after each superstep and the last matches the final steps", async () => {
    const { app, worker } = fixture();
    const chunks = await collect(streamWorkflow(app, three(worker), "go", { streamMode: "values" }));
    expect(chunks.map((chunk) => Object.keys(chunk.state))).toEqual([
      ["input"], ["input", "first"], ["input", "first", "second"], ["input", "first", "second", "output"]
    ]);
    const both = await collect(streamWorkflow(app, three(worker), "go", { streamMode: ["values", "updates"] }));
    const updated = Object.fromEntries(both.flatMap((c) => c.mode === "updates" ? [[c.chunk.nodeId, c.chunk.output]] : []));
    const lastValues = both.filter((c) => c.mode === "values").at(-1);
    expect(lastValues?.chunk.state).toEqual(updated);
  });

  it("a list of modes yields tagged mode/chunk tuples", async () => {
    const { app, worker } = fixture();
    const chunks = await collect(streamWorkflow(app, three(worker), "go", { streamMode: ["values", "updates"] }));
    expect(new Set(chunks.map((chunk) => chunk.mode))).toEqual(new Set(["values", "updates"]));
    expect(chunks.filter((chunk) => chunk.mode === "updates")).toHaveLength(4);
    expect(chunks.filter((chunk) => chunk.mode === "values")).toHaveLength(4);
  });

  it("an invalid mode throws a TypeError before the run starts", async () => {
    const { app, worker } = fixture();
    let ran = false;
    const original = app.runWorkflow.bind(app);
    app.runWorkflow = ((...args: Parameters<typeof original>) => { ran = true; return original(...args); }) as typeof app.runWorkflow;
    expect(() => streamWorkflow(app, three(worker), "go", { streamMode: "bogus" as never })).toThrow(TypeError);
    expect(ran).toBe(false);
  });

  it("keeps the enclosing path on subgraph chunks", async () => {
    const { app, worker } = fixture();
    const leaf = defineWorkflow({ name: "Leaf", steps: [inputStep("input"), agentStep("answer", worker), outputStep("output")] });
    const root = defineWorkflow({ name: "Root", steps: [inputStep("input"), subworkflowStep("inner", leaf), outputStep("output")] });
    const chunks = await collect(streamWorkflow(app, root, "go", { streamMode: "updates" }));
    expect(chunks.find((chunk) => chunk.nodeId === "answer")?.path).toEqual(["inner"]);
    expect(chunks.find((chunk) => chunk.nodeId === "inner")?.path).toEqual([]);
  });

  it("breaking iteration aborts the run", async () => {
    const { app, worker } = fixture();
    let signal: AbortSignal | undefined;
    const original = app.runWorkflow.bind(app);
    app.runWorkflow = ((w: Parameters<typeof original>[0], i: Parameters<typeof original>[1], o: Parameters<typeof original>[2]) => { signal = o?.signal; return original(w, i, o); }) as typeof app.runWorkflow;
    for await (const chunk of streamWorkflow(app, three(worker), "go", { streamMode: "updates" })) { void chunk; break; }
    expect(signal?.aborted).toBe(true);
  });

  it("a single mode narrows the chunk type", () => {
    const { app, worker } = fixture();
    const single = streamWorkflow(app, three(worker), "go", { streamMode: "updates" });
    expectTypeOf(single).toEqualTypeOf<AsyncGenerator<StreamModeChunks["updates"], void, unknown>>();
    void single.return(undefined);
  });

  it("messages yields the model stream events of agent steps with their node id", async () => {
    const { app, worker } = fixture();
    const chunks = await collect(streamWorkflow(app, three(worker), "go", { streamMode: "messages" }));
    expect(chunks.map((chunk) => chunk.nodeId)).toEqual(expect.arrayContaining(["first", "second"]));
    expect(chunks.every((chunk) => chunk.path.length === 0)).toBe(true);
    expect(chunks.some((chunk) => chunk.event.kind === "model.stream.delta" && chunk.event.content !== undefined)).toBe(true);
  });

  it("custom yields what a tool reports while the workflow runs", async () => {
    const { app } = fixture();
    const reporter: ToolDefinition = {
      name: "reporter", description: "Reports progress.", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true }, execute() { reportToolProgress({ done: 1 }); reportToolProgress("half"); return "ok"; }
    };
    const wf = defineWorkflow({ name: "Report", steps: [inputStep("input"), toolStep("report", reporter, { arguments: {} }), outputStep("output")] });
    const chunks = await collect(streamWorkflow(app, wf, "go", { streamMode: "custom" }));
    expect(chunks).toEqual([{ done: 1 }, "half"]);
    const tagged = await collect(streamWorkflow(app, wf, "go", { streamMode: ["custom", "tasks"] }));
    expect(tagged.filter((chunk) => chunk.mode === "custom").map((chunk) => chunk.chunk)).toEqual([{ done: 1 }, "half"]);
  });

  it("a single mode is proven narrow by the compiler", () => {
    const { app, worker } = fixture();
    const single = streamWorkflow(app, three(worker), "go", { streamMode: "tasks" });
    // @ts-expect-error a `tasks` chunk is not an `updates` chunk
    const wrong: AsyncGenerator<{ readonly nodeId: string; readonly output: unknown }, void, unknown> = single;
    void wrong;
    const listed = streamWorkflow(app, three(worker), "go", { streamMode: ["tasks"] as const });
    expectTypeOf(listed).toEqualTypeOf<AsyncGenerator<{ readonly mode: "tasks"; readonly chunk: StreamModeChunks["tasks"] }, void, unknown>>();
    void single.return(undefined); void listed.return(undefined);
  });
});
