import { describe, expect, it } from "vitest";
import {
  agent, agentStep, createAgentTool, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, runAgent,
  streamWorkflow, subworkflowStep, type AgentSpec, type JsonObject, type ModelProvider, type RuntimeModelStreamEventHandler
} from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";

const inputSchema: JsonObject = {
  type: "object", properties: { question: { type: "string" } }, required: ["question"], additionalProperties: false
};

function childTool(words: string) {
  const child = scriptedModel({ id: "child-model", stream: true, turns: [words] });
  return createAgentTool({
    name: "ask_child", description: "Ask the child.",
    agent: agent({ id: "child", name: "Child", model: child.id, instructions: "Answer.", tools: [], memory: false }),
    options: { providers: [child], autoTracing: false },
    inputSchema, mapInput: (input) => String(input.question), selectOutput: (output) => ({ answer: String(output.content) })
  });
}
const parentTurns = [
  { toolCalls: [{ id: "call-7", name: "ask_child", arguments: { question: "q" } }] },
  "parent done"
];
const deltaText = (event: { readonly kind: string; readonly content?: unknown }): string => event.kind === "model.stream.delta" ? String(event.content ?? "") : "";

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of stream) out.push(item);
  return out;
}

describe("nested model stream", () => {
  it("streamWorkflow messages carries a subworkflow agent step's deltas with the subworkflow path", async () => {
    const provider: ModelProvider = {
      id: "inner-provider", supports: ["text"],
      async generate() { return { content: "inner answer" }; },
      async *stream() {
        yield { kind: "model.stream.delta", content: "inner answer" };
        yield { kind: "model.stream.completed", response: { content: "inner answer" } };
      }
    };
    const worker: AgentSpec = { id: "worker", name: "Worker", instructions: "Answer.", model: provider.id, tools: [], sandbox: { mode: "none" }, learning: { mode: "off" } };
    const app = createOmega({ providers: [provider], agents: [worker], tools: [], trace: new InMemoryTraceSink() });
    const leaf = defineWorkflow({ name: "Leaf", steps: [inputStep("input"), agentStep("answer", worker), outputStep("output")] });
    const root = defineWorkflow({ name: "Root", steps: [inputStep("input"), subworkflowStep("inner", leaf), outputStep("output")] });
    const chunks = await collect(streamWorkflow(app, root, "go", { streamMode: "messages" }));
    const deltas = chunks.filter((chunk) => chunk.event.kind === "model.stream.delta");
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.every((chunk) => chunk.path.join("/") === "inner" && chunk.nodeId === "answer")).toBe(true);
  });

  it("an agent-as-tool child's deltas reach the parent's listener tagged with the tool namespace, between the call and its result", async () => {
    const parent = scriptedModel({ id: "parent-model", stream: true, turns: parentTurns });
    const log: string[] = [];
    const seen: Array<{ text: string; ns: readonly string[] | undefined }> = [];
    const onModelStreamEvent: RuntimeModelStreamEventHandler = (event, context) => {
      const text = deltaText(event);
      if (text !== "") { seen.push({ text, ns: context.ns }); log.push(`delta:${context.ns?.join("/") ?? "-"}`); }
    };
    await runAgent({ name: "Parent", model: parent.id, instructions: "Call.", tools: [childTool("alpha beta gamma")] }, "go", {
      providers: [parent], autoTracing: false,
      run: { onModelStreamEvent, onToolPlan: () => { log.push("plan"); }, onToolResult: () => { log.push("result"); } }
    });
    const childDeltas = seen.filter((item) => item.ns !== undefined);
    expect(childDeltas.length).toBeGreaterThan(0);
    expect(childDeltas.every((item) => item.ns?.length === 1 && item.ns[0] === "tool:call-7")).toBe(true);
    expect(childDeltas.map((item) => item.text).join("").replace(/\s+/g, " ").trim()).toBe("alpha beta gamma");
    // The parent's own tokens carry no ns.
    expect(seen.filter((item) => item.ns === undefined).map((item) => item.text).join("")).toContain("parent");
    const plan = log.indexOf("plan"), result = log.indexOf("result");
    const first = log.indexOf("delta:tool:call-7"), last = log.lastIndexOf("delta:tool:call-7");
    expect(plan).toBeGreaterThanOrEqual(0);
    expect(first).toBeGreaterThan(plan);
    expect(last).toBeLessThan(result);
  });

  it("a run with no listener still runs an agent-as-tool child", async () => {
    const parent = scriptedModel({ id: "parent-model", stream: true, turns: parentTurns });
    const output = await runAgent({ name: "Parent", model: parent.id, instructions: "Call.", tools: [childTool("one two")] }, "go", { providers: [parent], autoTracing: false });
    expect(String(output.content)).toBe("parent done");
  });

  it("streamWorkflow messages carries an agent step's tool child deltas with the tool path", async () => {
    const parent = scriptedModel({ id: "parent-model", stream: true, turns: parentTurns });
    const worker: AgentSpec = { id: "worker", name: "Worker", instructions: "Call.", model: parent.id, tools: ["ask_child"], sandbox: { mode: "none" }, learning: { mode: "off" } };
    const app = createOmega({ providers: [parent], agents: [worker], tools: [childTool("alpha beta")], trace: new InMemoryTraceSink() });
    const wf = defineWorkflow({ name: "Tooly", steps: [inputStep("input"), agentStep("work", worker), outputStep("output")] });
    const chunks = await collect(streamWorkflow(app, wf, "go", { streamMode: "messages" }));
    const nested = chunks.filter((chunk) => chunk.event.kind === "model.stream.delta" && chunk.path.length > 0);
    expect(nested.length).toBeGreaterThan(0);
    expect(nested.every((chunk) => chunk.path.join("/") === "tool:call-7" && chunk.nodeId === "work")).toBe(true);
    expect(chunks.some((chunk) => chunk.event.kind === "model.stream.delta" && chunk.path.length === 0)).toBe(true);
  });

  it("with no listener an agent run with a tool records this exact trace kind sequence", async () => {
    const parent = scriptedModel({ id: "parent-model", stream: true, turns: parentTurns });
    const trace = new InMemoryTraceSink();
    await runAgent({ name: "Parent", model: parent.id, instructions: "Call.", tools: [childTool("alpha beta")] }, "go", { providers: [parent], trace, autoTracing: false });
    const kinds = (await trace.list()).map((event) => event.kind);
    expect(kinds).toMatchInlineSnapshot(`
      [
        "run.started",
        "agent.contract.evaluated",
        "run.checkpointed",
        "model.requested",
        "model.stream.started",
        "model.stream.tool_call",
        "model.stream.completed",
        "model.responded",
        "tool.started",
        "tool.finished",
        "model.requested",
        "model.stream.started",
        "model.stream.delta",
        "model.stream.delta",
        "model.stream.completed",
        "model.responded",
        "run.finished",
      ]
    `);
  });

  it("with no listener a workflow run emits this exact event kind sequence", async () => {
    const parent = scriptedModel({ id: "parent-model", stream: true, turns: parentTurns });
    const worker: AgentSpec = { id: "worker", name: "Worker", instructions: "Call.", model: parent.id, tools: ["ask_child"], sandbox: { mode: "none" }, learning: { mode: "off" } };
    const trace = new InMemoryTraceSink();
    const app = createOmega({ providers: [parent], agents: [worker], tools: [childTool("alpha beta")], trace });
    const wf = defineWorkflow({ name: "Tooly", steps: [inputStep("input"), agentStep("work", worker), outputStep("output")] });
    await app.runWorkflow(wf, "go");
    expect((await trace.list()).map((event) => event.kind)).toMatchInlineSnapshot(`
      [
        "workflow.started",
        "workflow.step.started",
        "workflow.step.finished",
        "agent.context_lease.created",
        "agent.message.sent",
        "agent.task.delegated",
        "workflow.checkpointed",
        "workflow.step.started",
        "run.started",
        "agent.contract.evaluated",
        "run.checkpointed",
        "model.requested",
        "model.stream.started",
        "workflow.model.stream",
        "model.stream.tool_call",
        "workflow.model.stream",
        "model.stream.completed",
        "workflow.model.stream",
        "model.responded",
        "tool.started",
        "tool.finished",
        "model.requested",
        "model.stream.started",
        "workflow.model.stream",
        "model.stream.delta",
        "workflow.model.stream",
        "model.stream.delta",
        "workflow.model.stream",
        "model.stream.completed",
        "workflow.model.stream",
        "model.responded",
        "run.finished",
        "workflow.step.finished",
        "agent.context_lease.created",
        "agent.message.sent",
        "workflow.checkpointed",
        "workflow.step.started",
        "workflow.step.finished",
        "workflow.checkpointed",
        "workflow.checkpointed",
        "workflow.finished",
      ]
    `);
  });
});
