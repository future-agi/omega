import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import {
  AnthropicMessagesProvider,
  createOmega,
  InMemoryWorkflowStore,
  memoryFilesTool,
  SqliteWorkflowStore,
  type AgentSpec,
  type AnthropicMessagesOptions,
  type JsonObject,
  type Message,
  type ModelRequest,
  type ModelToolSchema,
  type ToolDefinition,
  type ToolExecutionContext,
  type WorkflowStore
} from "./index.js";
import { anthropicToolInputSchema } from "./structured-output-native.js";

// Anthropic's client-side memory tool (Claude docs "Memory tool"): the request carries `{ "type": "memory_20250818",
// "name": "memory" }` with no schema and no beta header; Claude calls `memory` with `command` view | create |
// str_replace | insert | delete | rename on paths under `/memories`, and the client runs them against its own storage.
// Omega's `memoryFilesTool({ store })` runs them on a WorkflowStore namespace (default ["memories"]); Anthropic
// Messages sends it as the typed tool by default on Claude 4 and later, and `clientTools: { memory: false }` opts out.

const context = {} as ToolExecutionContext;
const run = (memory: ToolDefinition, input: JsonObject) => memory.execute(input, context) as Promise<unknown>;

describe("memoryFilesTool commands", () => {
  let store: WorkflowStore;
  let memory: ToolDefinition;
  beforeEach(() => { store = new InMemoryWorkflowStore(); memory = memoryFilesTool({ store }); });

  it("is the `memory` tool, and an empty /memories views as its listing, not an error", async () => {
    expect(memory.name).toBe("memory");
    expect(await run(memory, { command: "view", path: "/memories" })).toBe(
      "Here're the files and directories up to 2 levels deep in /memories, excluding hidden items and node_modules:\n0\t/memories"
    );
  });

  it("create writes a file, view shows it with 6-wide line numbers, and a view_range picks lines", async () => {
    expect(await run(memory, { command: "create", path: "/memories/notes.txt", file_text: "one\ntwo\nthree\n" }))
      .toBe("File created successfully at: /memories/notes.txt");
    expect(await run(memory, { command: "view", path: "/memories/notes.txt" }))
      .toBe("Here's the content of /memories/notes.txt with line numbers:\n     1\tone\n     2\ttwo\n     3\tthree");
    expect(await run(memory, { command: "view", path: "/memories/notes.txt", view_range: [2, -1] }))
      .toBe("Here's the content of /memories/notes.txt with line numbers:\n     2\ttwo\n     3\tthree");
    expect(await store.get(["memories"], "/memories/notes.txt")).toMatchObject({ value: { text: "one\ntwo\nthree\n" } });
  });

  it("create refuses an existing file; view lists files two levels deep with sizes, skipping hidden ones", async () => {
    await run(memory, { command: "create", path: "/memories/a.txt", file_text: "x".repeat(1536) });
    await run(memory, { command: "create", path: "/memories/proj/b.md", file_text: "b" });
    await run(memory, { command: "create", path: "/memories/proj/deep/c.md", file_text: "c" });
    await run(memory, { command: "create", path: "/memories/.hidden", file_text: "h" });
    await expect(run(memory, { command: "create", path: "/memories/a.txt", file_text: "y" })).rejects.toThrow("Error: File /memories/a.txt already exists");
    expect(await run(memory, { command: "view", path: "/memories" })).toBe([
      "Here're the files and directories up to 2 levels deep in /memories, excluding hidden items and node_modules:",
      "1.5K\t/memories", "1.5K\t/memories/a.txt", "2\t/memories/proj", "1\t/memories/proj/b.md", "1\t/memories/proj/deep"
    ].join("\n"));
    await expect(run(memory, { command: "view", path: "/memories/none.txt" }))
      .rejects.toThrow("The path /memories/none.txt does not exist. Please provide a valid path.");
  });

  it("str_replace edits one unique occurrence and refuses a missing or repeated old_str", async () => {
    await run(memory, { command: "create", path: "/memories/p.txt", file_text: "color: blue\nsize: m\ncolor: blue\n" });
    await expect(run(memory, { command: "str_replace", path: "/memories/p.txt", old_str: "color: blue", new_str: "x" }))
      .rejects.toThrow("No replacement was performed. Multiple occurrences of old_str `color: blue` in lines: 1, 3. Please ensure it is unique");
    await expect(run(memory, { command: "str_replace", path: "/memories/p.txt", old_str: "red", new_str: "x" }))
      .rejects.toThrow("No replacement was performed, old_str `red` did not appear verbatim in /memories/p.txt.");
    await expect(run(memory, { command: "str_replace", path: "/memories/q.txt", old_str: "a", new_str: "b" }))
      .rejects.toThrow("Error: The path /memories/q.txt does not exist. Please provide a valid path.");
    const edited = await run(memory, { command: "str_replace", path: "/memories/p.txt", old_str: "size: m", new_str: "size: l" });
    expect(String(edited)).toMatch(/^The memory file has been edited\.\n/);
    expect(String(edited)).toContain("     2\tsize: l");
    expect((await store.get(["memories"], "/memories/p.txt"))!.value.text).toBe("color: blue\nsize: l\ncolor: blue\n");
  });

  it("insert puts text after a line (0 is the start) and refuses a line out of range", async () => {
    await run(memory, { command: "create", path: "/memories/todo.txt", file_text: "a\nb\n" });
    expect(await run(memory, { command: "insert", path: "/memories/todo.txt", insert_line: 0, insert_text: "first\n" }))
      .toBe("The file /memories/todo.txt has been edited.");
    await run(memory, { command: "insert", path: "/memories/todo.txt", insert_line: 2, insert_text: "after-a" });
    expect((await store.get(["memories"], "/memories/todo.txt"))!.value.text).toBe("first\na\nafter-a\nb\n");
    await expect(run(memory, { command: "insert", path: "/memories/todo.txt", insert_line: 9, insert_text: "z" }))
      .rejects.toThrow("Error: Invalid `insert_line` parameter: 9. It should be within the range of lines of the file: [0, 5]");
  });

  it("delete removes a file or a whole directory, never /memories itself", async () => {
    await run(memory, { command: "create", path: "/memories/a.txt", file_text: "a" });
    await run(memory, { command: "create", path: "/memories/d/x.txt", file_text: "x" });
    await run(memory, { command: "create", path: "/memories/d/e/y.txt", file_text: "y" });
    await run(memory, { command: "create", path: "/memories/dd.txt", file_text: "keep" });
    expect(await run(memory, { command: "delete", path: "/memories/d" })).toBe("Successfully deleted /memories/d");
    expect(await run(memory, { command: "delete", path: "/memories/a.txt" })).toBe("Successfully deleted /memories/a.txt");
    await expect(run(memory, { command: "delete", path: "/memories" })).rejects.toThrow(/cannot delete the \/memories directory/i);
    await expect(run(memory, { command: "delete", path: "/memories/a.txt" })).rejects.toThrow("Error: The path /memories/a.txt does not exist");
    expect((await store.search(["memories"])).map((item) => item.key)).toEqual(["/memories/dd.txt"]);
  });

  it("rename moves a file or directory, refuses an existing destination and the root, and keeps the source on refusal", async () => {
    await run(memory, { command: "create", path: "/memories/draft.txt", file_text: "d" });
    await run(memory, { command: "create", path: "/memories/final.txt", file_text: "f" });
    await run(memory, { command: "create", path: "/memories/dir/n.txt", file_text: "n" });
    await expect(run(memory, { command: "rename", old_path: "/memories/draft.txt", new_path: "/memories/final.txt" }))
      .rejects.toThrow("Error: The destination /memories/final.txt already exists");
    await expect(run(memory, { command: "rename", old_path: "/memories", new_path: "/memories/x" })).rejects.toThrow(/cannot rename the \/memories directory/i);
    await expect(run(memory, { command: "rename", old_path: "/memories/dir", new_path: "/memories/dir/sub" })).rejects.toThrow(/inside itself/);
    expect(await run(memory, { command: "rename", old_path: "/memories/draft.txt", new_path: "/memories/old/draft.txt" }))
      .toBe("Successfully renamed /memories/draft.txt to /memories/old/draft.txt");
    await run(memory, { command: "rename", old_path: "/memories/dir", new_path: "/memories/moved" });
    expect((await store.search(["memories"])).map((item) => item.key).sort())
      .toEqual(["/memories/final.txt", "/memories/moved/n.txt", "/memories/old/draft.txt"]);
    expect((await store.get(["memories"], "/memories/moved/n.txt"))!.value.text).toBe("n");
  });

  it("refuses every path outside /memories, including traversal and encoded traversal, and touches nothing", async () => {
    await store.put(["other"], "/memories/secret", { text: "s" });
    await store.put(["memories"], "/etc/passwd", { text: "outside" });
    const bad = ["/memories/../etc/passwd", "/memories/a/../../x", "/etc/passwd", "memories/a", "/memoriesx/a", "/memories//a",
      "/memories/./a", "/memories/%2e%2e/a", "/memories/a%2Fb", "/memories\\..\\a", "/memories/a\0b", ""];
    for (const path of bad) {
      await expect(run(memory, { command: "view", path }), path).rejects.toThrow(/outside \/memories/);
      await expect(run(memory, { command: "create", path, file_text: "x" }), path).rejects.toThrow(/outside \/memories/);
      await expect(run(memory, { command: "delete", path }), path).rejects.toThrow(/outside \/memories/);
      await expect(run(memory, { command: "rename", old_path: "/memories/a", new_path: path }), path).rejects.toThrow(/outside \/memories/);
      await expect(run(memory, { command: "rename", old_path: path, new_path: "/memories/b" }), path).rejects.toThrow(/outside \/memories/);
    }
    expect((await store.search([])).map((item) => [item.namespace, item.key]))
      .toEqual(expect.arrayContaining([[["other"], "/memories/secret"], [["memories"], "/etc/passwd"]]));
    expect(await store.search([])).toHaveLength(2);
  });

  it("keeps to its own namespace: another namespace's records are neither listed nor deleted", async () => {
    await store.put(["memories", "nested"], "/memories/n.txt", { text: "other" });
    const scoped = memoryFilesTool({ store, namespace: ["memories", "ada"] });
    await run(scoped, { command: "create", path: "/memories/mine.txt", file_text: "m" });
    await expect(run(memory, { command: "view", path: "/memories/mine.txt" })).rejects.toThrow(/does not exist/);
    await expect(run(memory, { command: "delete", path: "/memories/n.txt" })).rejects.toThrow(/does not exist/);
    expect(await store.get(["memories", "nested"], "/memories/n.txt")).toBeDefined();
  });
});

describe("memoryFilesTool review repairs", () => {
  let store: WorkflowStore;
  let memory: ToolDefinition;
  beforeEach(() => { store = new InMemoryWorkflowStore(); memory = memoryFilesTool({ store }); });

  it("refuses a path with a lone surrogate, which a store could not find again", async () => {
    await expect(run(memory, { command: "create", path: "/memories/s\uD800", file_text: "x" })).rejects.toThrow(/outside \/memories/);
    expect(await run(memory, { command: "create", path: "/memories/ok-\uD83D\uDE00", file_text: "x" })).toMatch(/created/);
  });

  it("a rename whose target would be too long writes nothing", async () => {
    await run(memory, { command: "create", path: `/memories/d/${"b".repeat(200)}`, file_text: "long" });
    await run(memory, { command: "create", path: "/memories/d/a", file_text: "short" });
    await expect(run(memory, { command: "rename", old_path: "/memories/d", new_path: `/memories/${"x".repeat(50)}` })).rejects.toThrow(/too long/);
    expect((await store.search(["memories"])).map((item) => item.key).sort()).toEqual(["/memories/d/a", `/memories/d/${"b".repeat(200)}`]);
  });

  it("never overwrites, deletes or moves a record in the namespace that is not a memory file", async () => {
    await store.put(["memories"], "/memories/cfg", { other: 1 });
    await store.put(["memories"], "/memories/dir/cfg", { other: 2 });
    await run(memory, { command: "create", path: "/memories/a", file_text: "a" });
    await expect(run(memory, { command: "create", path: "/memories/cfg", file_text: "hi" })).rejects.toThrow(/already exists/);
    await expect(run(memory, { command: "rename", old_path: "/memories/a", new_path: "/memories/cfg" })).rejects.toThrow(/already exists/);
    await expect(run(memory, { command: "delete", path: "/memories/dir" })).rejects.toThrow(/not a memory file/);
    await expect(run(memory, { command: "str_replace", path: "/memories/cfg", old_str: "1", new_str: "2" })).rejects.toThrow(/not a memory file/);
    expect((await store.get(["memories"], "/memories/cfg"))!.value).toEqual({ other: 1 });
    expect((await store.get(["memories"], "/memories/dir/cfg"))!.value).toEqual({ other: 2 });
  });

  it("str_replace counts occurrences without overlap and names each line once", async () => {
    await run(memory, { command: "create", path: "/memories/o.txt", file_text: "aaa\nx x\n" });
    expect(await run(memory, { command: "str_replace", path: "/memories/o.txt", old_str: "aa", new_str: "b" })).toMatch(/edited/);
    await expect(run(memory, { command: "str_replace", path: "/memories/o.txt", old_str: "x", new_str: "y" }))
      .rejects.toThrow("Multiple occurrences of old_str `x` in lines: 2. Please ensure it is unique");
  });
});

describe("memoryFilesTool persists across runs on a SqliteWorkflowStore", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "omega-memory-files-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("a file one store wrote is there after the database is reopened", async () => {
    const path = join(root, "memories.db");
    const first = new SqliteWorkflowStore({ path });
    await run(memoryFilesTool({ store: first }), { command: "create", path: "/memories/progress.md", file_text: "step 1 done\n" });
    first.close();
    const second = new SqliteWorkflowStore({ path });
    expect(await run(memoryFilesTool({ store: second }), { command: "view", path: "/memories/progress.md" }))
      .toBe("Here's the content of /memories/progress.md with line numbers:\n     1\tstep 1 done");
    second.close();
  });
});

// ---- Anthropic Messages wire ----

/** Anthropic's streamed form of one scripted turn of text and tool_use blocks. */
function sse(blocks: readonly Record<string, unknown>[], stopReason: string): Response {
  const events: Record<string, unknown>[] = [{ type: "message_start", message: { id: "msg_1", model: "m", usage: { input_tokens: 1, output_tokens: 0 } } }];
  blocks.forEach((block, index) => {
    const text = block.type === "text";
    events.push({ type: "content_block_start", index, content_block: text ? { type: "text", text: "" } : { type: "tool_use", id: block.id, name: block.name, input: {} } });
    events.push({ type: "content_block_delta", index, delta: text ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } }, { type: "message_stop" });
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

function anthropic(options: Record<string, unknown> = {}, turns: Record<string, unknown>[][] = [[{ type: "text", text: "done" }]]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const content = turns[Math.min(bodies.length - 1, turns.length - 1)]!;
    const stopReason = content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
    if (body.stream) return sse(content, stopReason);
    return Response.json({ id: "msg_1", model: "m", role: "assistant", content, stop_reason: stopReason, usage: { input_tokens: 1, output_tokens: 1 } });
  });
  const provider = new AnthropicMessagesProvider({
    id: "anthropic", model: "claude-sonnet-4-5", authMode: "apiKey", token: () => "unused", fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options
  } as AnthropicMessagesOptions);
  return { provider, bodies };
}

const schemaOf = (tool: ToolDefinition): ModelToolSchema => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
const notes: ModelToolSchema = { name: "notes", description: "Notes.", inputSchema: { type: "object", properties: {} } };
function request(tools: readonly ModelToolSchema[], messages?: Message[]): ModelRequest {
  return { agent: { id: "a", name: "A", instructions: "Help.", model: "m" }, messages: messages ?? [{ role: "user", content: "hi" }], modalities: ["text"], tools: [...tools] };
}
const wireTools = (body: Record<string, unknown> | undefined) => body?.tools as Record<string, unknown>[];

describe("Anthropic Messages sends memoryFilesTool as memory_20250818", () => {
  const memory = schemaOf(memoryFilesTool({ store: new InMemoryWorkflowStore() }));

  it("is ON by default: the memory tool goes as the typed tool, with no schema and no beta header", async () => {
    const { provider, bodies } = anthropic();
    await provider.generate(request([notes, memory]));
    expect(wireTools(bodies[0])).toEqual([
      { name: "notes", description: "Notes.", input_schema: notes.inputSchema },
      // A first request that offers tools caches its prefix: the last tool carries the breakpoint.
      { type: "memory_20250818", name: "memory", cache_control: { type: "ephemeral" } }
    ]);
  });

  it("clientTools: { memory: false } opts out: the memory tool goes as a plain JSON-schema tool", async () => {
    const { provider, bodies } = anthropic({ clientTools: { memory: false } });
    await provider.generate(request([memory]));
    // The plain tool is a strict function tool: its schema is shaped for the API (bounds the API refuses are left out).
    expect(wireTools(bodies[0])).toEqual([{ name: "memory", description: memory.description, input_schema: anthropicToolInputSchema(memory.inputSchema), strict: true, cache_control: { type: "ephemeral" } }]);
  });

  it("an unsupported (Claude 3) model gets the plain tool", async () => {
    for (const model of ["claude-3-7-sonnet-20250219", "claude-3-5-haiku-latest", "us.anthropic.claude-3-haiku-20240307-v1:0"]) {
      const { provider, bodies } = anthropic({ model });
      await provider.generate(request([memory]));
      expect(wireTools(bodies[0]), model).toEqual([{ name: "memory", description: memory.description, input_schema: memory.inputSchema, cache_control: { type: "ephemeral" } }]);
    }
  });

  it("a third-party Anthropic-protocol server, or a model that is not Claude, gets the plain tool unless asked", async () => {
    const plain = [{ name: "memory", description: memory.description, input_schema: memory.inputSchema, cache_control: { type: "ephemeral" } }];
    for (const options of [{ baseUrl: "https://api.minimax.io/anthropic" }, { model: "MiniMax-M2" }, { model: "anthropic.claude-v2" }]) {
      const { provider, bodies } = anthropic(options);
      await provider.generate(request([memory]));
      expect(wireTools(bodies[0]), JSON.stringify(options)).toEqual(plain);
    }
    const asked = anthropic({ baseUrl: "https://api.minimax.io/anthropic", clientTools: { memory: "memory_20250818" } });
    await asked.provider.generate(request([memory]));
    expect(wireTools(asked.bodies[0])).toEqual([{ type: "memory_20250818", name: "memory", cache_control: { type: "ephemeral" } }]);
  });

  it("a failed call goes back as its error text with is_error", async () => {
    const { provider, bodies } = anthropic();
    const messages: Message[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "memory", arguments: { command: "view", path: "/x" } }] },
      { role: "tool", name: "memory", toolCallId: "t1", content: JSON.stringify({ ok: false, error: "Error: The path \"/x\" is outside /memories" }) }
    ];
    await provider.generate(request([memory], messages));
    const sent = bodies[0]!.messages as { content: Record<string, unknown>[] }[];
    expect(sent[2]!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "t1", content: "Error: The path \"/x\" is outside /memories", is_error: true });
  });

  it("(control) another tool named memory, with its own schema, stays a plain tool", async () => {
    const own: ModelToolSchema = { name: "memory", description: "Mine.", inputSchema: { type: "object", properties: { q: { type: "string" } } } };
    const { provider, bodies } = anthropic();
    await provider.generate(request([own]));
    expect(wireTools(bodies[0])).toEqual([{ name: "memory", description: "Mine.", input_schema: own.inputSchema, cache_control: { type: "ephemeral" } }]);
  });

  it("sends a memory result back as its text, not a JSON string", async () => {
    const { provider, bodies } = anthropic();
    const messages: Message[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "memory", arguments: { command: "view", path: "/memories" } }] },
      { role: "tool", name: "memory", toolCallId: "t1", content: JSON.stringify("Here're the files\n0\t/memories") }
    ];
    await provider.generate(request([memory], messages));
    const sent = bodies[0]!.messages as { content: Record<string, unknown>[] }[];
    expect(sent[1]!.content).toEqual([{ type: "tool_use", id: "t1", name: "memory", input: { command: "view", path: "/memories" } }]);
    expect(sent[2]!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "t1", content: "Here're the files\n0\t/memories" });
  });
});

describe("memoryFilesTool through an Omega run", () => {
  it("a memory call runs against the store and a later run reads what the earlier one wrote", async () => {
    const store = new InMemoryWorkflowStore();
    const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "anthropic", tools: ["memory"] };
    async function once(input: JsonObject) {
      const { provider, bodies } = anthropic({}, [[{ type: "tool_use", id: "toolu_1", name: "memory", input }], [{ type: "text", text: "ok" }]]);
      const app = createOmega({ providers: [provider], memory: new InMemoryMemoryStore(), tools: [memoryFilesTool({ store })], agents: [agent], defaultAgent: "a" });
      await app.run("go");
      return (bodies[1]!.messages as { content: Record<string, unknown>[] }[]).at(-1)!.content[0]!;
    }
    expect(await once({ command: "create", path: "/memories/user.md", file_text: "likes tea\n" }))
      .toMatchObject({ type: "tool_result", content: "File created successfully at: /memories/user.md" });
    expect(await once({ command: "view", path: "/memories/user.md" }))
      .toMatchObject({ content: "Here's the content of /memories/user.md with line numbers:\n     1\tlikes tea" });
    const refused = await once({ command: "view", path: "/memories/../x" });
    expect(String(refused.content)).toMatch(/outside \/memories/);
    expect(String(refused.content)).not.toMatch(/^"|\\n/);
  });
});
