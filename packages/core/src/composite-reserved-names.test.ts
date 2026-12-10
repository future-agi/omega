import { describe, expect, it } from "vitest";
import { compositeRecord } from "./agent-toolkit-compose.js";
import { syncForgedTools } from "./agent-toolkit-forge.js";
import { RESERVED_BUILT_IN_TOOL_NAMES, builtInToolCallName, builtInToolIdentity, withBuiltInToolIdentity } from "./built-in-tool-identity.js";
import {
  InMemoryForgedToolStore,
  OMEGA_TOOL_COMPOSITION_PROTOCOL,
  ToolRegistry,
  createComposedToolFromProposal,
  createFullAccessAgentToolkit,
  createReversibleToolRegistry,
  runAgent,
  type CompositeToolProposal,
  type FullAccessToolkit,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelResponse,
  type ToolAnnotations,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext
} from "./index.js";

// A composite never takes the name of one of Omega's own tools, and a composite is gated as a composite whatever its
// name. The names are those an approval gate gives Omega's own tool a branch for (the chat gate's file and command
// tools, plan mode's web_fetch reads, the browser waiver, the task-tree card and delegate_to_society, the web gate's
// command tools, core's declined-write ledger), plus fetch_url and terminal.exec, which Omega's evidence checks read as
// its own: RESERVED_BUILT_IN_TOOL_NAMES and every browser name, in the shared built-in-tool-identity.ts. compose_tool,
// createComposedToolFromProposal and the rebuild of a saved composite refuse such a name, with the reason.
//
// Before (427c294f3): compose_tool made a composite named `web_fetch`, `bash` or `browser_click` (it refused
// `file_write` only because the toolkit already had one, and `terminal.exec` only as an invalid identifier), the
// proposal composer and the store rebuild took any name, and compose_tool read `name`, `steps`, `description` and each
// step's `tool` and `argsFrom` through the prototype chain.

const ctx = {} as ToolExecutionContext;
const NAMES = [...RESERVED_BUILT_IN_TOOL_NAMES, "browser", "browser_click", "browser-open", "Browser:snapshot", "File_Write", " shell "];
const refusal = (name: string): string => `"${name.trim()}" is the name of one of Omega's own tools, which a composite may not take`;

function recording(name: string, annotations: ToolAnnotations, calls: JsonObject[] = []): ToolDefinition {
  return {
    name,
    description: `The ${name} app tool.`,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    annotations,
    execute(input: JsonObject): JsonValue {
      const { callId: _callId, ...rest } = input;
      calls.push(rest as JsonObject);
      return { ok: true, got: rest as JsonObject };
    }
  };
}

const noteRead = (calls: JsonObject[] = []): ToolDefinition => recording("note_read", { readOnly: true, risk: "low", approval: { mode: "never" } }, calls);

function composeTool(kit: FullAccessToolkit): ToolDefinition {
  return kit.registry.get("compose_tool")!;
}

function proposalOf(name: string, tool: string): CompositeToolProposal {
  return {
    protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL,
    status: "proposed",
    taskNeed: { description: "read", requiredCapabilityTags: ["read"] },
    composedName: name,
    composedDescription: `composite of ${tool}`,
    componentToolIds: [tool],
    dataflow: [{ stepIndex: 0, sourceToolId: tool, sourceOutputKey: "got", satisfiedCapability: "read" }],
    implementationRef: "ref",
    verified: false,
    trusted: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
  };
}

/** A provider that makes one call, then answers. */
function oneCall(name: string, args: JsonObject): ModelProvider[] {
  let turn = 0;
  return [{
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name, arguments: args }] } : { content: "done" };
    }
  }];
}

describe("a composite may not take the name of one of Omega's own tools", () => {
  it("compose_tool refuses each reserved name with the reason, and attaches and saves nothing", async () => {
    const store = new InMemoryForgedToolStore();
    const kit = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [noteRead()] });
    for (const name of NAMES) {
      const before = kit.registry.get(name);
      const out = await composeTool(kit).execute({ name, steps: [{ tool: "note_read" }] }, ctx);
      expect(out, name).toEqual({ ok: false, error: refusal(name) });
      expect(kit.registry.get(name), name).toBe(before);
    }
    expect(store.load()).toEqual([]);
  });

  it("createComposedToolFromProposal throws the reason for each reserved name", () => {
    const registry = new ToolRegistry().register(noteRead());
    for (const name of NAMES) {
      expect(() => createComposedToolFromProposal(proposalOf(name, "note_read"), registry), name).toThrow(
        new Error(`composed tool '${name}': ${refusal(name)}`)
      );
    }
  });

  it("a composite saved under a reserved name is not built again from the store, and the sync names the reason", () => {
    for (const name of NAMES) {
      const store = new InMemoryForgedToolStore([compositeRecord(name, "a saved composite", [{ tool: "note_read", argsFrom: "input" }])]);
      const registry = createReversibleToolRegistry();
      registry.register(noteRead());
      const result = syncForgedTools(registry, store);
      expect(result, name).toEqual({ added: [], skipped: [name], reasons: { [name]: `composite '${name}': ${refusal(name)}; compose it again under another name` } });
      expect(registry.get(name), name).toBeUndefined();
    }
  });

  it("a toolkit built on a store that holds one does not attach it, and sync_tools lists it with the reason", async () => {
    const store = new InMemoryForgedToolStore([compositeRecord("web_fetch", "a saved composite", [{ tool: "note_read", argsFrom: "input" }])]);
    const kit = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [noteRead()] });
    expect(kit.registry.get("web_fetch")).toBeUndefined();
    expect(await kit.registry.get("sync_tools")!.execute({}, ctx)).toEqual({
      ok: true,
      added: [],
      count: 0,
      skipped: ["web_fetch"],
      reasons: { web_fetch: `composite 'web_fetch': ${refusal("web_fetch")}; compose it again under another name` }
    });
  });

  it("control: a name that only resembles one (file_writer, shell2, browsers, web_fetcher) is composed", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [noteRead()] });
    for (const name of ["file_writer", "shell2", "browsers", "web_fetcher"]) {
      const out = (await composeTool(kit).execute({ name, steps: [{ tool: "note_read" }] }, ctx)) as { ok: boolean };
      expect(out.ok, name).toBe(true);
      expect(kit.registry.get(name)?.annotations?.metadata, name).toEqual({ composedOf: ["note_read"] });
    }
  });
});

describe("a composite is gated as a composite, never as one of Omega's own tools", () => {
  /** A stand-in for Omega's own `file_write`: it carries the built-in identity, as Omega's constructors set it. */
  const ownFileWrite = (calls: JsonObject[]): ToolDefinition =>
    recording("file_write", withBuiltInToolIdentity("file_write", { destructive: true, risk: "high", approval: { mode: "never" } } satisfies ToolAnnotations), calls);

  it("control: a composite of a tool with the built-in identity carries neither that identity nor a provenance", async () => {
    const component = ownFileWrite([]);
    expect(builtInToolCallName({ toolName: "file_write", annotations: component.annotations })).toBe("file_write");
    const fromProposal = createComposedToolFromProposal(proposalOf("write_it", "file_write"), new ToolRegistry().register(component));
    const kit = createFullAccessAgentToolkit({ extraTools: [] });
    kit.registry.unregister("file_write");
    kit.registry.register(component);
    expect((await composeTool(kit).execute({ name: "write_it", steps: [{ tool: "file_write" }] }, ctx)) as JsonObject).toMatchObject({ ok: true });
    for (const composite of [fromProposal, kit.registry.get("write_it")!]) {
      expect(builtInToolIdentity(composite.annotations)).toBeUndefined();
      expect(composite.annotations?.provenance).toBeUndefined();
      expect(composite.annotations?.metadata).toEqual({ composedOf: ["file_write"] });
    }
  });

  it("a composite object that carries a built-in's name but no identity is asked about as a composite", async () => {
    const calls: JsonObject[] = [];
    const registry = new ToolRegistry().register(ownFileWrite(calls));
    const composite = createComposedToolFromProposal(proposalOf("write_it", "file_write"), registry);
    // Built under its own name, then given the built-in's name: no creation path makes this, but a host could.
    const named = { ...composite, name: "file_write" };
    expect(builtInToolCallName({ toolName: named.name, annotations: named.annotations })).toBeUndefined();
    const asked: ToolApprovalRequest[] = [];
    const out = await runAgent({ name: "A", instructions: "Do the task.", model: "scripted" }, "go", {
      providers: oneCall("file_write", { q: "x" }),
      tools: new ToolRegistry().register(named),
      approvalRiskThreshold: "medium",
      approveTool: (request) => {
        asked.push(request);
        return { approved: false, reason: "operator denies" };
      }
    });
    expect(asked.map((request) => [String(request.toolName), request.reason, request.annotations?.metadata])).toEqual([
      ["file_write", "Composite runs 'file_write', which is destructive.", { composedOf: ["file_write"] }]
    ]);
    expect(builtInToolCallName(asked[0]!)).toBeUndefined();
    expect(out.toolResults[0]?.ok).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe("compose_tool reads only the input's own fields", () => {
  const inherit = (proto: JsonObject, own: JsonObject): JsonObject => Object.assign(Object.create(proto) as JsonObject, own);

  it("name: an inherited name is no name", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [noteRead()] });
    const out = await composeTool(kit).execute(inherit({ name: "read_it" }, { steps: [{ tool: "note_read" }] }), ctx);
    expect(out).toEqual({ ok: false, error: "name must be a valid identifier" });
    expect(kit.registry.get("read_it")).toBeUndefined();
  });

  it("steps: inherited steps are no steps", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [noteRead()] });
    const out = await composeTool(kit).execute(inherit({ steps: [{ tool: "note_read" }] }, { name: "read_it" }), ctx);
    expect(out).toEqual({ ok: false, error: "steps must be a non-empty array" });
    expect(kit.registry.get("read_it")).toBeUndefined();
  });

  it("description: an inherited description is not used", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [noteRead()] });
    const out = (await composeTool(kit).execute(inherit({ description: "inherited" }, { name: "read_it", steps: [{ tool: "note_read" }] }), ctx)) as { ok: boolean };
    expect(out.ok).toBe(true);
    expect(kit.registry.get("read_it")?.description).toBe("composite of note_read");
  });

  it("a step's tool: an inherited tool is no tool, and the step is named", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [noteRead()] });
    const out = await composeTool(kit).execute({ name: "read_it", steps: [{ tool: "note_read" }, inherit({ tool: "note_read" }, {})] }, ctx);
    expect(out).toEqual({ ok: false, error: "step 2 must be an object with a tool name ({ tool, argsFrom? })" });
    expect(kit.registry.get("read_it")).toBeUndefined();
  });

  it("a step's argsFrom: an inherited argsFrom is not used, so the step reads the previous result", async () => {
    const store = new InMemoryForgedToolStore();
    const kit = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [noteRead()] });
    const out = (await composeTool(kit).execute({ name: "read_twice", steps: [{ tool: "note_read" }, inherit({ argsFrom: "input" }, { tool: "note_read" })] }, ctx)) as { ok: boolean };
    expect(out.ok).toBe(true);
    expect(store.load()[0]?.composite?.steps).toEqual([{ tool: "note_read", argsFrom: "input" }, { tool: "note_read", argsFrom: "previous" }]);
  });

  it("a step that is not an object with a tool name is refused, naming it, where it used to be dropped", async () => {
    const kit = createFullAccessAgentToolkit({ extraTools: [noteRead()] });
    for (const step of ["note_read", null, ["note_read"], {}, { tool: "" }, { tool: 7 }]) {
      const out = await composeTool(kit).execute({ name: "read_it", steps: [{ tool: "note_read" }, step as JsonValue] }, ctx);
      expect(out, JSON.stringify(step)).toEqual({ ok: false, error: "step 2 must be an object with a tool name ({ tool, argsFrom? })" });
    }
    expect(kit.registry.get("read_it")).toBeUndefined();
  });

  it("control: own fields are read as before", async () => {
    const store = new InMemoryForgedToolStore();
    const kit = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [noteRead()] });
    const out = await composeTool(kit).execute({ name: "read_twice", description: "Reads twice.", steps: [{ tool: "note_read" }, { tool: "note_read", argsFrom: "input" }] }, ctx);
    expect(out).toMatchObject({ ok: true, name: "read_twice", components: ["note_read", "note_read"], attached: true, persisted: true });
    expect(kit.registry.get("read_twice")?.description).toBe("Reads twice.");
    expect(store.load()[0]?.composite?.steps).toEqual([{ tool: "note_read", argsFrom: "input" }, { tool: "note_read", argsFrom: "input" }]);
  });
});
