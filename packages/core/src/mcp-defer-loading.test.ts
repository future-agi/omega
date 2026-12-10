import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ToolRegistry,
  importMcpTools,
  type JsonObject,
  type McpCallToolResult,
  type McpClient,
  type McpTool
} from "./index.js";

// `importMcpTools` takes a `deferLoading` option: `true` defers every imported tool, a list of server tool names
// defers those, a function decides per tool. A deferred tool is sent with `defer_loading: true` when the provider
// sets `toolSearch`. Without the option the tools are what they were.

const SCHEMA: JsonObject = { type: "object", properties: { id: { type: "string" } }, additionalProperties: false };
const mcpTool = (name: string): McpTool => ({ name, description: `Tool ${name}.`, inputSchema: SCHEMA });

function server(names: string[]): McpClient & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async listTools() {
      return names.map(mcpTool);
    },
    async callTool(name: string): Promise<McpCallToolResult> {
      calls.push(name);
      return { content: [{ type: "text", text: `ran ${name}` }] };
    }
  };
}

const flagged = (tools: readonly { name: string; deferLoading?: boolean }[]) =>
  tools.filter((entry) => Object.hasOwn(entry, "deferLoading") && entry.deferLoading === true).map((entry) => entry.name);

describe("importMcpTools deferLoading", () => {
  it("defers every imported tool with deferLoading: true", async () => {
    const tools = await importMcpTools(server(["a", "b"]), { deferLoading: true });
    expect(flagged(tools)).toEqual(["mcp_a", "mcp_b"]);
  });

  it("defers only the named server tools with a list, ignoring the name prefix", async () => {
    const tools = await importMcpTools(server(["a", "b", "c"]), { namePrefix: "files_", deferLoading: ["b", "c"] });
    expect(tools.map((entry) => entry.name)).toEqual(["files_a", "files_b", "files_c"]);
    expect(flagged(tools)).toEqual(["files_b", "files_c"]);
  });

  it("lets a function choose per tool, passing it the server's tool", async () => {
    const seen: string[] = [];
    const tools = await importMcpTools(server(["a", "b"]), {
      deferLoading: (entry) => {
        seen.push(entry.name);
        return entry.name === "b";
      }
    });
    expect(seen).toEqual(["a", "b"]);
    expect(flagged(tools)).toEqual(["mcp_b"]);
  });

  it("still calls the server tool when deferred", async () => {
    const client = server(["a"]);
    const [deferred] = await importMcpTools(client, { deferLoading: true });
    await deferred!.execute({ id: "1" } as never, undefined as never);
    expect(client.calls).toEqual(["a"]);
  });

  it("reaches the provider schema from ToolRegistry.schemas()", async () => {
    const registry = new ToolRegistry();
    for (const entry of await importMcpTools(server(["a", "b"]), { deferLoading: ["b"] })) registry.register(entry);
    const schemas = registry.schemas();
    expect(schemas.find((schema) => schema.name === "mcp_a")).not.toHaveProperty("deferLoading");
    expect(schemas.find((schema) => schema.name === "mcp_b")?.deferLoading).toBe(true);
  });

  it("sends defer_loading and one search tool to Anthropic with toolSearch set", async () => {
    const bodies: Record<string, unknown>[] = [];
    const provider = new AnthropicMessagesProvider({
      id: "anthropic-mcp-defer", model: "claude-sonnet-5", toolSearch: "bm25",
      baseUrl: "https://provider.example.invalid", authMode: "apiKey", token: () => "synthetic-auth-placeholder",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({
          id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5",
          content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }
        });
      }) as typeof fetch
    });
    const registry = new ToolRegistry();
    for (const entry of await importMcpTools(server(["a", "b"]), { deferLoading: ["b"] })) registry.register(entry);
    await provider.generate({ messages: [{ role: "user", content: "hi" }], tools: registry.schemas() } as never);
    const wire = (bodies[0]?.tools ?? []) as Record<string, unknown>[];
    expect(wire.find((entry) => entry.name === "mcp_b")).toMatchObject({ defer_loading: true });
    expect(wire.find((entry) => entry.name === "mcp_a")).not.toHaveProperty("defer_loading");
    expect(wire.filter((entry) => String(entry.type ?? "").startsWith("tool_search_tool_"))).toHaveLength(1);
  });

  it("imports tools unchanged with no option (control)", async () => {
    const tools = await importMcpTools(server(["a"]));
    expect(Object.hasOwn(tools[0]!, "deferLoading")).toBe(false);
    expect(flagged(await importMcpTools(server(["a"]), { deferLoading: false }))).toEqual([]);
    expect(flagged(await importMcpTools(server(["a"]), { deferLoading: [] }))).toEqual([]);
  });

  it("reads the option as an own field, never from Object.prototype (control)", async () => {
    const proto = Object.prototype as unknown as Record<string, unknown>;
    proto.deferLoading = true;
    try {
      expect(flagged(await importMcpTools(server(["a"]), {}))).toEqual([]);
      expect(flagged(await importMcpTools(server(["a"])))).toEqual([]);
    } finally {
      delete proto.deferLoading;
    }
  });

  for (const bad of ["yes", 1, null, {}, [1], [""], ["a", 2]]) {
    it(`throws a TypeError for deferLoading: ${JSON.stringify(bad)}`, async () => {
      await expect(importMcpTools(server(["a"]), { deferLoading: bad as never })).rejects.toThrow(TypeError);
    });
  }

  it("throws a TypeError when the function returns a non-boolean", async () => {
    await expect(importMcpTools(server(["a"]), { deferLoading: (() => "yes") as never })).rejects.toThrow(TypeError);
  });
});
