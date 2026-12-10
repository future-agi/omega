import { describe, expect, it, vi } from "vitest";
import { createAgentTool } from "./agent-as-tool.js";
import { runAgent } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { emulateTools } from "./tool-emulator.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, JsonValue, ToolAnnotations, ToolDefinition, ToolExecutionContext } from "./types.js";

const schema: JsonObject = { type: "object", properties: {}, additionalProperties: false };
const unannotated = Symbol.for("omega.agent-tool.unannotated");
function fixture(annotations?: ToolAnnotations): ToolDefinition {
  return { name: "probe", description: "Probe.", inputSchema: schema, annotations, execute: vi.fn(() => "real") };
}

async function run(tool: ToolDefinition, unannotatedTools: "ask" | "allow" = "allow") {
  const provider = scriptedModel({ id: "emulator-preservation", turns: [
    { toolCalls: [{ id: "probe-call", name: "probe", arguments: {} }] }, "Finished."
  ] });
  const approveTool = vi.fn(() => ({ approved: false }));
  const output = await runAgent({ name: "Preservation", model: provider.id, tools: [tool] }, "Call probe.", {
    providers: [provider], autoTracing: false, unannotatedTools, approveTool
  });
  return { output, provider, approveTool };
}

function declarations(kind: "base" | "class getter" | "non-enumerable", values: ToolAnnotations): ToolAnnotations {
  if (kind === "base") return Object.create(values) as ToolAnnotations;
  if (kind === "non-enumerable") return Object.defineProperties({}, Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, { value }])
  ));
  class Annotations {
    #values = values;
    get approval() { return this.#values.approval; }
    get timeoutMs() { return this.#values.timeoutMs; }
    get metadata() { return this.#values.metadata; }
  }
  return new Annotations();
}

describe("emulateTools runtime preservation", () => {
  it.each([undefined, {}] as const)("keeps omitted annotations distinct from explicit %s under ask", async (annotations) => {
    const tool = fixture(annotations);
    const emulate = vi.fn(() => "fake");
    const [wrapped] = emulateTools([tool], { emulate });
    const { output, approveTool } = await run(wrapped!, "ask");
    expect(approveTool).toHaveBeenCalledTimes(annotations === undefined ? 1 : 0);
    expect(emulate).toHaveBeenCalledTimes(annotations === undefined ? 0 : 1);
    expect(output.toolResults[0]?.ok).toBe(annotations !== undefined);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(tool.annotations).toBe(annotations);
  });

  it("retains the agent-tool unannotated marker and nested-provider metadata through repeated wrapping", async () => {
    const tool = createAgentTool({
      name: "probe", description: "Ask a child.", inputSchema: schema,
      agent: { name: "Child", model: "unused", tools: [] },
      mapInput: () => "hello", selectOutput: () => "child output"
    });
    const emulate = vi.fn(() => "fake");
    const [wrapped] = emulateTools(emulateTools([tool], { emulate }), { emulate });
    const { output, approveTool } = await run(wrapped!, "ask");
    expect(approveTool).toHaveBeenCalledOnce();
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(emulate).not.toHaveBeenCalled();
    expect(Object.getOwnPropertyDescriptor(wrapped!.annotations, unannotated)).toMatchObject({ value: true, enumerable: false });
    expect(wrapped!.annotations?.metadata).toEqual({ ...tool.annotations?.metadata, emulated: true });
    expect(tool.annotations?.metadata?.emulated).toBeUndefined();
  });

  it.each(["base", "class getter", "non-enumerable"] as const)("preserves %s approval declarations at the actual runtime gate", async (kind) => {
    const annotations = declarations(kind, { approval: { mode: "always", reason: "Review simulation too." } });
    const tool = fixture(annotations);
    const emulate = vi.fn(() => "fake");
    const [wrapped] = emulateTools([tool], { emulate });
    const { output, approveTool } = await run(wrapped!);
    expect(approveTool).toHaveBeenCalledOnce();
    expect(approveTool).toHaveBeenCalledWith(expect.objectContaining({ reason: "Review simulation too." }), expect.any(Object));
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(emulate).not.toHaveBeenCalled();
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it.each(["base", "class getter", "non-enumerable"] as const)("preserves %s timeout and metadata declarations", async (kind) => {
    const metadata = Object.freeze({ source: "fixture", nested: { kept: true } });
    const tool = fixture(declarations(kind, { timeoutMs: 5, metadata }));
    const emulate = vi.fn(() => new Promise<JsonValue>(() => {}));
    const [wrapped] = emulateTools([tool], { emulate });
    const result = await new ToolRegistry({ toolTimeoutMs: 50 }).register(wrapped!).execute("probe", {}, {} as ToolExecutionContext);
    expect(result).toMatchObject({ ok: false, error: "Tool probe timed out after 5 ms.", metadata: { timeoutMs: 5 } });
    expect(wrapped!.annotations?.metadata).toEqual({ ...metadata, emulated: true });
    expect(wrapped!.annotations?.metadata?.nested).toBe(metadata.nested);
    expect(tool.execute).not.toHaveBeenCalled();
  });

  it.each(["class", "non-enumerable"] as const)("preserves %s tool contract fields and model projection", async (kind) => {
    const projection = vi.fn((_output: JsonValue) => ({ public: true }));
    class BaseTool implements ToolDefinition {
      #name = "probe";
      #schema = schema;
      #projection = projection;
      get name() { return this.#name; }
      get description() { return `${this.#name} description`; }
      get inputSchema() { return this.#schema; }
      get projectResultForModel() { return this.#projection; }
      get annotations(): ToolAnnotations { return { readOnly: true }; }
      execute() { throw new Error("Real tool must not execute."); }
    }
    class ChildTool extends BaseTool {}
    const source = new ChildTool();
    const tool = kind === "class" ? source : Object.defineProperties({}, Object.fromEntries(
      ["name", "description", "inputSchema", "projectResultForModel", "annotations", "execute"].map((key) =>
        [key, { value: Reflect.get(source, key) }])
    )) as ToolDefinition;
    const raw = { public: true, secret: "not for model" };
    const [wrapped] = emulateTools([tool], { emulate: () => raw });
    expect(wrapped!.name).toBe("probe");
    expect(wrapped!.description).toBe("probe description");
    expect(wrapped!.inputSchema).toBe(schema);
    // Forwarded to the original receiver rather than copied; the run below proves it projects once.
    expect(wrapped!.projectResultForModel).toEqual(expect.any(Function));
    const { output, provider } = await run(wrapped!);
    expect(output.toolResults[0]?.content).toEqual(raw);
    expect(projection).toHaveBeenCalledOnce();
    const message = provider.requests[1]?.messages.find((item) => item.role === "tool");
    expect(JSON.parse(String(message?.content))).toEqual({ public: true });
  });

  it.each(["annotations", "approval", "timeoutMs"] as const)("refuses trap-only %s rather than erasing a runtime restriction", (field) => {
    const annotations = { approval: { mode: "always" as const }, timeoutMs: 1 };
    const tool = fixture(field === "annotations" ? undefined : new Proxy({}, {
      get: (target, key, receiver) => key === field ? annotations[field] : Reflect.get(target, key, receiver)
    }));
    const source = field === "annotations" ? new Proxy(tool, {
      get: (target, key, receiver) => key === "annotations" ? annotations : Reflect.get(target, key, receiver),
      getOwnPropertyDescriptor: (target, key) => key === "annotations" ? undefined : Reflect.getOwnPropertyDescriptor(target, key)
    }) : tool;
    expect(() => emulateTools([source], { emulate: () => "fake" })).toThrow(field);
  });

  it("ignores Object.prototype defaults while snapshotting declared fields", () => {
    const fields = ["approval", "risk", "destructive", "timeoutMs", "metadata", "projectResultForModel"];
    const previous = fields.map((field) => Object.getOwnPropertyDescriptor(Object.prototype, field));
    const inherited = vi.fn(() => { throw new Error("Polluted default read."); });
    let wrapped: ToolDefinition | undefined;
    try {
      for (const field of fields) Object.defineProperty(Object.prototype, field, { configurable: true, get: inherited });
      [wrapped] = emulateTools([fixture({})], { emulate: () => "fake" });
    } finally {
      for (const [index, field] of fields.entries()) {
        const descriptor = previous[index];
        if (descriptor) Object.defineProperty(Object.prototype, field, descriptor);
        else Reflect.deleteProperty(Object.prototype, field);
      }
    }
    expect(inherited).not.toHaveBeenCalled();
    expect(wrapped!.annotations).toEqual({ metadata: { emulated: true } });
    expect(wrapped!.projectResultForModel).toBeUndefined();
  });
});
