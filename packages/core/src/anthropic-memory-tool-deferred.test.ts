import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, InMemoryWorkflowStore, memoryFilesTool, type AnthropicMessagesOptions, type ModelRequest, type ModelToolSchema } from "./index.js";

// A typed client tool (bash, text editor, memory) is loaded by Anthropic itself, so a tool marked deferLoading is always
// sent as a plain tool that tool search can find, never as a typed tool and never with a typed `type` next to
// defer_loading (the API refuses that). This file covers the memory tool next to bash and the editor, every way the
// request can name it: the default mapping, an explicit clientTools entry, a non-deferred tool, and the whole set at once.

const asSchema = (deferLoading?: boolean): ModelToolSchema => {
  const memory = memoryFilesTool({ store: new InMemoryWorkflowStore() });
  return { name: memory.name, description: memory.description, inputSchema: memory.inputSchema, ...(deferLoading === undefined ? {} : { deferLoading }) } as ModelToolSchema;
};
const tool = (name: string, properties: Record<string, unknown>, deferLoading?: boolean): ModelToolSchema => ({
  name, description: `The ${name} tool.`, inputSchema: { type: "object", properties }, ...(deferLoading === undefined ? {} : { deferLoading })
});
const shell = (deferLoading?: boolean) => tool("shell", { command: { type: "string" } }, deferLoading);
const editFile = (deferLoading?: boolean) => tool("edit_file", { path: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" } }, deferLoading);
const fileRead = tool("file_read", { path: { type: "string" } });
const other = tool("notes_save", { id: { type: "string" } }, true);

async function wire(tools: ModelToolSchema[], options: Record<string, unknown> = {}, model = "claude-sonnet-4-5-20250929"): Promise<Record<string, unknown>[]> {
  let body: Record<string, unknown> | undefined;
  const fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ id: "m", model: "m", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
  };
  const provider = new AnthropicMessagesProvider({ id: "anthropic", model, authMode: "apiKey", token: () => "unused", fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options } as AnthropicMessagesOptions);
  await provider.generate({ agent: { id: "a", name: "A", instructions: "Help.", model: "test" }, messages: [{ role: "user", content: "go" }], modalities: ["text"], tools } as ModelRequest);
  return body!.tools as Record<string, unknown>[];
}

const SEARCH = { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" };
const MEMORY = { type: "memory_20250818", name: "memory" };

function expectInvariants(entries: Record<string, unknown>[]): void {
  expect(entries.filter((entry) => entry.type === SEARCH.type)).toHaveLength(1);
  expect(entries.filter((entry) => entry.defer_loading === true && typeof entry.type === "string" && entry.type !== undefined)).toEqual([]);
  expect(new Set(entries.map((entry) => entry.name)).size).toBe(entries.length);
}

describe("a deferred memory tool is sent plain, like bash and the editor", () => {
  it("the default mapping: a deferred memory tool is a plain deferred tool with its schema, and no memory_20250818 entry", async () => {
    const entries = await wire([asSchema(true), fileRead, other]);
    const memory = entries.find((entry) => entry.name === "memory")!;
    expect(memory).toMatchObject({ name: "memory", defer_loading: true, input_schema: expect.any(Object) });
    expect(memory.type).toBeUndefined();
    expect(entries.some((entry) => entry.type === MEMORY.type)).toBe(false);
    expectInvariants(entries);
  });

  it("an explicit clientTools memory entry for a deferred tool is also sent plain", async () => {
    const entries = await wire([asSchema(true), fileRead, other], { clientTools: { memory: "memory_20250818" } });
    expect(entries.find((entry) => entry.name === "memory")).toMatchObject({ defer_loading: true, input_schema: expect.any(Object) });
    expect(entries.some((entry) => entry.type === MEMORY.type)).toBe(false);
    expectInvariants(entries);
  });

  it("a memory tool that is not deferred is still the typed tool, with no schema and no defer_loading", async () => {
    const entries = await wire([asSchema(), fileRead, other]);
    expect(entries.filter((entry) => entry.name === "memory")).toEqual([MEMORY]);
    expectInvariants(entries);
  });

  it("an explicit deferLoading:false is not deferred", async () => {
    const entries = await wire([asSchema(false), fileRead, other]);
    expect(entries.filter((entry) => entry.name === "memory")).toEqual([MEMORY]);
  });

  it("the whole set at once: each typed tool once, never typed next to defer_loading, one tool_search entry", async () => {
    for (const deferred of [{ memory: true }, { memory: true, shell: true }, { memory: true, edit: true }, { memory: false, shell: true, edit: true }, {}]) {
      const entries = await wire([asSchema(deferred.memory), shell(deferred.shell), editFile(deferred.edit), fileRead, other]);
      expectInvariants(entries);
      const typed = entries.filter((entry) => typeof entry.type === "string" && entry.type !== SEARCH.type).map((entry) => entry.type);
      expect(new Set(typed).size).toBe(typed.length);
      const wanted = [
        ...(deferred.memory === true ? [] : [MEMORY.type]),
        ...(deferred.shell === true ? [] : ["bash_20250124"]),
        ...(deferred.edit === true ? [] : ["text_editor_20250728"])
      ];
      expect([...typed].sort()).toEqual([...wanted].sort());
    }
  });

  it("with {memory:false}, clientTools:false or a non-Anthropic baseUrl the memory tool is plain, deferred or not", async () => {
    for (const options of [{ clientTools: { memory: false } }, { clientTools: false }, { baseUrl: "https://llm.example.test/v1" }]) {
      const entries = await wire([asSchema(), fileRead, other], options);
      expect(entries.some((entry) => entry.type === MEMORY.type), JSON.stringify(options)).toBe(false);
      expect(new Set(entries.map((entry) => entry.name)).size).toBe(entries.length);
    }
  });
});
