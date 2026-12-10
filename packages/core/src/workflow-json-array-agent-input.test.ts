import { describe, expect, it } from "vitest";
import { EchoModelProvider, ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";
import type { ContentPart, JsonObject, JsonValue, ModelProvider } from "./types.js";

function workflow(config: JsonObject = {}): AgentWorkflow {
  return {
    id: "json-array-agent-input",
    name: "JSON array agent input",
    entryNodeIds: ["input"],
    outputNodeId: "output",
    nodes: [
      { id: "input", kind: "input" },
      { id: "summarize", kind: "agent", config: { agentId: "summarizer", ...config } },
      { id: "output", kind: "output", config: { inputFrom: "nodes.summarize.content" } }
    ],
    edges: [
      { id: "input-summarize", source: "input", target: "summarize" },
      { id: "summarize-output", source: "summarize", target: "output" }
    ]
  };
}

function runner(provider: ModelProvider): AgentWorkflowRunner {
  return new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider) }),
    agents: [{ id: "summarizer", name: "Summarizer", instructions: "Summarize the input.", model: provider.id }]
  });
}

// These are JSON records, not content parts, even when a business discriminator
// happens to name a supported modality. Required payloads and field types matter.
const recordArrays: { name: string; input: JsonValue[] }[] = [
  { name: "invoice rows", input: [{ type: "invoice", id: "INV-1", amount: 25 }] },
  { name: "unknown type with text", input: [{ type: "invoice", text: "INV-1", amount: 25 }] },
  { name: "mixed text and business rows", input: [{ type: "text", text: "Invoices" }, { type: "invoice", id: "INV-1" }] },
  { name: "text without text", input: [{ type: "text", id: "ROW-1" }] },
  { name: "non-string text", input: [{ type: "text", text: 25 }] },
  { name: "event without name", input: [{ type: "event", payload: {} }] },
  { name: "non-string event name", input: [{ type: "event", name: 25, payload: {} }] },
  { name: "event without payload", input: [{ type: "event", name: "invoice.created" }] },
  { name: "null event payload", input: [{ type: "event", name: "invoice.created", payload: null }] },
  { name: "array event payload", input: [{ type: "event", name: "invoice.created", payload: [] }] },
  { name: "scalar event payload", input: [{ type: "event", name: "invoice.created", payload: "INV-1" }] },
  { name: "image without a source", input: [{ type: "image", id: "ROW-1" }] },
  { name: "audio without a source", input: [{ type: "audio", id: "ROW-1" }] },
  { name: "video without a source", input: [{ type: "video", id: "ROW-1" }] },
  { name: "file without a source", input: [{ type: "file", id: "ROW-1" }] },
  { name: "non-string media data", input: [{ type: "image", data: 25 }] },
  { name: "non-string media URL", input: [{ type: "file", url: 25 }] },
  { name: "invalid data alongside a URL", input: [{ type: "audio", data: false, url: "https://example.test/audio.wav" }] },
  { name: "invalid URL alongside data", input: [{ type: "image", data: "AAAA", url: false }] },
  { name: "non-string MIME type", input: [{ type: "text", text: "invoice", mimeType: 25 }] },
  { name: "non-object metadata", input: [{ type: "text", text: "invoice", metadata: [] }] },
  { name: "non-string filename", input: [{ type: "file", data: "AAAA", filename: 25 }] },
  { name: "unsupported image detail", input: [{ type: "image", data: "AAAA", imageDetail: "invoice" }] }
];

const mixedParts: ContentPart[] = [
  { type: "text", text: "Inspect these parts.", mimeType: "text/plain", metadata: { source: "fixture" } },
  { type: "image", data: "AAAA", mimeType: "image/png", imageDetail: "auto" },
  { type: "image", url: "https://example.test/image.png", imageDetail: "original" },
  { type: "audio", data: "AAAA", mimeType: "audio/wav" },
  { type: "audio", url: "https://example.test/audio.wav" },
  { type: "video", data: "AAAA", mimeType: "video/mp4" },
  { type: "video", url: "https://example.test/video.mp4" },
  { type: "file", data: "AAAA", mimeType: "application/pdf", filename: "invoice.pdf" },
  { type: "file", url: "https://example.test/invoice.pdf" },
  { type: "event", name: "invoice.created", payload: { id: "INV-1", lines: [25, null] }, metadata: {} },
  { type: "text", text: "End of input." }
];

const contentArrays: { name: string; input: ContentPart[] }[] = [
  { name: "text parts", input: [{ type: "text", text: "first" }, { type: "text", text: "last" }] },
  { name: "event parts", input: [{ type: "event", name: "invoice.created", payload: {} }] },
  { name: "all supported content variants", input: mixedParts },
  { name: "both binary sources", input: [{ type: "image", data: "AAAA", url: "https://example.test/image.png", imageDetail: "high" }] },
  { name: "low image detail", input: [{ type: "image", data: "AAAA", imageDetail: "low" }] },
  { name: "empty content array", input: [] }
];

describe("workflow JSON arrays at agent steps", () => {
  it.each(recordArrays)("serializes $name on a single incoming edge", async ({ input }) => {
    const result = await runner(new EchoModelProvider()).run(workflow(), { input });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe(`Echo: ${JSON.stringify(input)}`);
    expect(result.steps.find((step) => step.nodeId === "summarize")?.input).toEqual(input);
  });

  it.each(recordArrays)("serializes $name inside an interpolated input", async ({ input }) => {
    const result = await runner(new EchoModelProvider()).run(workflow({ input: "Rows: {{input}}" }), { input });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe(`Echo: Rows: ${JSON.stringify(input)}`);
  });

  it("sends selected business rows to a text-only model as JSON text", async () => {
    const model = scriptedModel({ turns: ["summarized"] });
    const rows = [{ type: "invoice", id: "INV-1", amount: 25 }];
    const result = await runner(model).run(workflow({ inputFrom: "input.rows" }), { input: { rows } });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("summarized");
    expect(model.calls).toBe(1);
    expect(model.requests[0]?.messages.find((message) => message.role === "user")?.content)
      .toBe('[{"type":"invoice","id":"INV-1","amount":25}]');
  });

  it.each<{ name: string; input: JsonValue; expected: string }>([
    { name: "plain strings", input: "hello", expected: "hello" },
    { name: "numbers", input: 25, expected: "25" },
    { name: "null", input: null, expected: "" },
    { name: "objects", input: { type: "invoice", amount: 25 }, expected: '{"type":"invoice","amount":25}' },
    { name: "untyped object arrays", input: [{ id: "INV-1", amount: 25 }], expected: '[{"id":"INV-1","amount":25}]' },
    { name: "primitive arrays", input: [25, "invoice", null], expected: '[25,"invoice",null]' },
    { name: "nested arrays", input: [[{ type: "invoice" }]], expected: '[[{"type":"invoice"}]]' },
    { name: "part and untyped object arrays", input: [{ type: "text", text: "invoice" }, { amount: 25 }], expected: '[{"type":"text","text":"invoice"},{"amount":25}]' }
  ])("keeps existing text conversion for $name", async ({ input, expected }) => {
    const result = await runner(new EchoModelProvider()).run(workflow(), { input });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe(`Echo: ${expected}`);
  });
});

describe("workflow content-part compatibility", () => {
  it.each(contentArrays)("preserves $name at the model boundary", async ({ input }) => {
    const model = scriptedModel({
      turns: ["received parts"],
      supports: ["text", "image", "audio", "video", "file", "event"]
    });
    const result = await runner(model).run(workflow(), { input });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("received parts");
    expect(model.calls).toBe(1);
    expect(model.requests[0]?.messages.find((message) => message.role === "user")?.content).toEqual(input);
  });

  it("keeps content-part summaries in interpolated strings", async () => {
    const input: ContentPart[] = [
      { type: "text", text: "invoice" },
      { type: "event", name: "invoice.created", payload: { id: "INV-1" } },
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "file", url: "https://example.test/invoice.pdf" }
    ];
    const result = await runner(new EchoModelProvider()).run(workflow({ input: "Parts: {{input}}" }), { input });

    expect(result.status).toBe("succeeded");
    expect(result.output).toBe("Echo: Parts: invoice [event:invoice.created] [image:image/png] [file:binary]");
  });

  it("still refuses genuine unsupported media before calling a text-only model", async () => {
    const model = scriptedModel({ turns: ["must not be called"] });
    const result = await runner(model).run(workflow(), {
      input: [{ type: "image", data: "AAAA", mimeType: "image/png" }]
    });

    expect(result.status).toBe("failed");
    expect(result.steps.find((step) => step.nodeId === "summarize")?.error)
      .toBe("Model provider scripted does not support required modalities: image.");
    expect(model.calls).toBe(0);
  });
});
