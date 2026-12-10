// One writer, two hosts: the code a graph runs calls getStreamWriter(), and a Studio attempt stores it as `studio.custom`,
// which the `custom` mode serves under the namespace of the node's graph. Deterministic; no server, no model.
import { describe, expect, it } from "vitest";
import {
  createOmega, defineWorkflow, getStreamWriter, InMemoryTraceSink, inputStep, mapStep, outputStep, subworkflowStep, toolStep, withStreamWriterScope,
  type AgentWorkflowStreamEvent, type ToolDefinition
} from "@omega/core";
import type { JsonObject } from "@omega/studio-protocol";
import { runWithStudioTaps } from "./attempt-taps.js";
import { studioModeFrames } from "./frames.js";

const started = { kind: "workflow.started", workflowId: "w", workflowRunId: "r", traceId: "t", timestamp: "2026-01-01T00:00:00.000Z" } as AgentWorkflowStreamEvent;

async function attempt(body: () => void): Promise<JsonObject[]> {
  const stored: JsonObject[] = [];
  await runWithStudioTaps({ runtime: undefined, contentLane: true, onEvent: (event) => { stored.push(event as unknown as JsonObject); } }, async (onEvent) => {
    await onEvent(started);
    body();
  });
  return stored.filter((event) => event.kind === "studio.custom");
}
const frames = (stored: JsonObject, subgraphs = true) => studioModeFrames("r", 1, stored, { modes: ["custom"], subgraphs }).map(({ mode, ns, data }) => ({ mode, ns, data }));

describe("getStreamWriter on the deployed server", () => {
  it("sends a custom frame from code that calls the writer", async () => {
    let wrote: boolean | undefined;
    const stored = await attempt(() => { wrote = getStreamWriter()({ stage: "load" }); });
    expect(wrote).toBe(true);
    expect(stored).toHaveLength(1);
    expect(frames(stored[0]!)).toMatchObject([{ mode: "custom", data: { data: { stage: "load" } } }]);
  });

  it("puts a nested graph's tool node, run by the workflow runner, in its graph's namespace", async () => {
    const writing: ToolDefinition = {
      name: "writer_tool", description: "Writes through the stream writer.", inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true },
      execute() { return { wrote: getStreamWriter("progress")({ done: 1 }) }; }
    };
    const wf = defineWorkflow({ name: "Outer", steps: [
      inputStep("input"),
      subworkflowStep("inner", defineWorkflow({ name: "Inner", steps: [inputStep("start"), toolStep("deep", writing, { arguments: {} }), outputStep("end")] })),
      outputStep("output")
    ] });
    const app = createOmega({ providers: [], agents: [], tools: [], trace: new InMemoryTraceSink() });
    const stored: JsonObject[] = [];
    await runWithStudioTaps({ runtime: undefined, contentLane: true, onEvent: (event) => { stored.push(event as unknown as JsonObject); } },
      async (onEvent) => { await app.runWorkflow(wf, "go", { onEvent }); });
    const custom = stored.filter((event) => event.kind === "studio.custom");
    expect(custom).toHaveLength(1);
    expect(frames(custom[0]!)).toEqual([{ mode: "custom", ns: ["inner"], data: { name: "progress", data: { done: 1 } } }]);
    expect(frames(custom[0]!, false)).toEqual([]);
    expect((custom[0]!.metadata as JsonObject).nodeId).toBe("deep");
  });

  it("names every enclosing graph two levels down, and a root tool node's frame has the root namespace", async () => {
    const writing: ToolDefinition = {
      name: "writer_tool", description: "Writes through the stream writer.", inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true },
      execute() { return { wrote: getStreamWriter()({ at: "here" }) }; }
    };
    const leaf = defineWorkflow({ name: "Leaf", steps: [inputStep("start"), toolStep("deep", writing, { arguments: {} }), outputStep("end")] });
    const mid = defineWorkflow({ name: "Mid", steps: [inputStep("start"), subworkflowStep("inner", leaf), outputStep("end")] });
    const wf = defineWorkflow({ name: "Outer", steps: [inputStep("input"), subworkflowStep("mid", mid), toolStep("top", writing, { arguments: {} }), outputStep("output")] });
    const app = createOmega({ providers: [], agents: [], tools: [], trace: new InMemoryTraceSink() });
    const stored: JsonObject[] = [];
    await runWithStudioTaps({ runtime: undefined, contentLane: true, onEvent: (event) => { stored.push(event as unknown as JsonObject); } },
      async (onEvent) => { await app.runWorkflow(wf, "go", { onEvent }); });
    const custom = stored.filter((event) => event.kind === "studio.custom");
    expect(custom.map((event) => frames(event)[0]?.ns)).toEqual([["mid", "inner"], []]);
    expect(custom.map((event) => frames(event, false).length)).toEqual([0, 1]);
  });

  it("gives a map item's custom frame the namespace its subgraph frames have", async () => {
    const writing: ToolDefinition = {
      name: "writer_tool", description: "Writes through the stream writer.", inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true },
      execute() { return { wrote: getStreamWriter()({ item: true }) }; }
    };
    const item = defineWorkflow({ name: "Item", steps: [inputStep("start"), toolStep("deep", writing, { arguments: {} }), outputStep("end")] });
    const wf = defineWorkflow({ name: "Mapped", steps: [inputStep("input"), mapStep("items", item), outputStep("output")] });
    const app = createOmega({ providers: [], agents: [], tools: [], trace: new InMemoryTraceSink() });
    const stored: JsonObject[] = [];
    await runWithStudioTaps({ runtime: app.runtime, contentLane: true, onEvent: (event) => { stored.push(event as unknown as JsonObject); } },
      async (onEvent) => { await app.runWorkflow(wf, ["a", "b"], { onEvent }); });
    const ns = (kind: string) => [...new Set(stored.filter((event) => event.kind === kind).map((event) => JSON.stringify((event.metadata as JsonObject).ns)))].sort();
    expect(ns("studio.custom")).toEqual(['["items[0]"]', '["items[1]"]']);
    expect(ns("studio.subgraph")).toEqual(ns("studio.custom"));
    expect(stored.filter((event) => event.kind === "studio.custom").map((event) => frames(event)[0]?.ns).sort()).toEqual([["items[0]"], ["items[1]"]]);
  });

  it("keeps the enclosing tool node's scope for a graph its code runs", async () => {
    const writing: ToolDefinition = {
      name: "writer_tool", description: "Writes through the stream writer.", inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true },
      execute() { return { wrote: getStreamWriter()({ inner: true }) }; }
    };
    const inner = defineWorkflow({ name: "Inner", steps: [inputStep("start"), toolStep("deep", writing, { arguments: {} }), outputStep("end")] });
    const app = createOmega({ providers: [], agents: [], tools: [], trace: new InMemoryTraceSink() });
    const host: ToolDefinition = {
      name: "host_tool", description: "Runs a graph.", inputSchema: { type: "object", properties: {} }, annotations: { readOnly: true },
      async execute() { await app.runWorkflow(inner, "go"); return "ran"; }
    };
    const wf = defineWorkflow({ name: "Outer", steps: [inputStep("input"), subworkflowStep("mid", defineWorkflow({ name: "Mid", steps: [inputStep("start"), toolStep("host", host, { arguments: {} }), outputStep("end")] })), outputStep("output")] });
    const stored: JsonObject[] = [];
    await runWithStudioTaps({ runtime: undefined, contentLane: true, onEvent: (event) => { stored.push(event as unknown as JsonObject); } },
      async (onEvent) => { await app.runWorkflow(wf, "go", { onEvent }); });
    const custom = stored.filter((event) => event.kind === "studio.custom");
    expect(custom).toHaveLength(1);
    expect(frames(custom[0]!)[0]?.ns).toEqual(["mid"]);
    expect((custom[0]!.metadata as JsonObject).nodeId).toBe("host");
  });

  it("puts the emitting node's graph in the frame's namespace", async () => {
    const stored = await attempt(() => { withStreamWriterScope({ nodeId: "deep", path: ["inner"] }, () => getStreamWriter("progress")({ done: 1 })); });
    expect(frames(stored[0]!)).toEqual([{ mode: "custom", ns: ["inner"], data: { name: "progress", data: { done: 1 } } }]);
    expect(frames(stored[0]!, false)).toEqual([]);
    expect((stored[0]!.metadata as JsonObject).nodeId).toBe("deep");
  });
});
