import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolRegistry, type JsonObject, type McpCallToolResult, type McpClient, type McpTool } from "./index.js";
import { connectOmegaMcpServers, loadOmegaMcpServers } from "./mcp-config.js";
import { connectAndRegisterMcpServer } from "./mcp-registry.js";

// A server declared in the MCP config file, the registry call or the harness can defer its tools: `deferLoading: true`
// for all of them or a list of the server's own tool names. The imported tools carry `deferLoading`, and
// `ToolRegistry.schemas()` shows it. Without the field nothing changes.

const SCHEMA: JsonObject = { type: "object", properties: { id: { type: "string" } }, additionalProperties: false };
const fake = (names: string[]): McpClient => ({
  async listTools(): Promise<McpTool[]> { return names.map((name) => ({ name, description: `Tool ${name}.`, inputSchema: SCHEMA })); },
  async callTool(name: string): Promise<McpCallToolResult> { return { content: [{ type: "text", text: `ran ${name}` }] }; }
});
const flagged = (tools: readonly { name: string; deferLoading?: boolean }[]) =>
  tools.filter((entry) => Object.hasOwn(entry, "deferLoading") && entry.deferLoading === true).map((entry) => entry.name);

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-defer-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("mcp config deferLoading", () => {
  it("reads deferLoading from the config file, as true or a list", async () => {
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ mcpServers: [
      { name: "all", command: "node", deferLoading: true },
      { name: "some", command: "node", deferLoading: ["b"] },
      { name: "none", command: "node" }
    ] }), "utf8");
    expect(await loadOmegaMcpServers({ env: { OMEGA_HOME: dir } })).toEqual([
      { name: "all", command: "node", deferLoading: true },
      { name: "some", command: "node", deferLoading: ["b"] },
      { name: "none", command: "node" }
    ]);
  });

  it.each([["a string", "yes"], ["a number", 1], ["a list with a non-string", ["a", 2]], ["a list with an empty name", [""]], ["an object", {}]])(
    "loads a server whose deferLoading is %s and fails only that server when it connects", async (_label, value) => {
      await writeFile(path.join(dir, "config.json"), JSON.stringify({ mcpServers: [{ name: "files", command: "node", deferLoading: value }] }), "utf8");
      const servers = await loadOmegaMcpServers({ env: { OMEGA_HOME: dir } });
      expect(servers.map((server) => server.name)).toEqual(["files"]);
      const mcp = await connectOmegaMcpServers(servers, { clientFactory: () => fake(["a"]) });
      expect(mcp.servers[0]).toMatchObject({ name: "files", status: "failed" });
      expect(mcp.servers[0]?.error).toMatch(/MCP server "files": deferLoading must be/);
    });

  it("one bad server in the file does not stop the good one from loading and connecting", async () => {
    await writeFile(path.join(dir, "config.json"), JSON.stringify({ mcpServers: [
      { name: "bad", command: "node", deferLoading: "yes" },
      { name: "good", command: "node", deferLoading: ["b"] }
    ] }), "utf8");
    const servers = await loadOmegaMcpServers({ env: { OMEGA_HOME: dir } });
    const mcp = await connectOmegaMcpServers(servers, { clientFactory: () => fake(["a", "b"]) });
    expect(mcp.servers.map((server) => [server.name, server.status])).toEqual([["bad", "failed"], ["good", "connected"]]);
    expect(flagged(mcp.tools)).toEqual(["good_b"]);
  });

  it("ignores an inherited deferLoading: nothing is deferred", async () => {
    Object.defineProperty(Object.prototype, "deferLoading", { value: true, configurable: true, enumerable: false, writable: true });
    try {
      const mcp = await connectOmegaMcpServers([{ name: "files", command: "x" }], { clientFactory: () => fake(["a", "b"]) });
      expect(mcp.servers[0]?.status).toBe("connected");
      expect(flagged(mcp.tools)).toEqual([]);
      const registry = new ToolRegistry();
      const result = await connectAndRegisterMcpServer("docs", registry, { allowlist: [{ id: "docs", name: "Docs", description: "d", transport: "stdio" as const, command: "x" }], client: fake(["a"]) });
      expect(flagged(result.tools)).toEqual([]);
    } finally {
      delete (Object.prototype as Record<string, unknown>).deferLoading;
    }
  });

  it("an empty list defers nothing, and a name the server does not offer is ignored (control)", async () => {
    const none = await connectOmegaMcpServers([{ name: "files", command: "x", deferLoading: [] }], { clientFactory: () => fake(["a"]) });
    expect(none.servers[0]?.status).toBe("connected");
    expect(flagged(none.tools)).toEqual([]);
    const missing = await connectOmegaMcpServers([{ name: "files", command: "x", deferLoading: ["nope", "a"] }], { clientFactory: () => fake(["a", "b"]) });
    expect(flagged(missing.tools)).toEqual(["files_a"]);
  });

  it("defers every tool of a server with deferLoading: true, and shows it in ToolRegistry.schemas()", async () => {
    const mcp = await connectOmegaMcpServers([{ name: "files", command: "x", deferLoading: true }], { clientFactory: () => fake(["a", "b"]) });
    expect(flagged(mcp.tools)).toEqual(["files_a", "files_b"]);
    const registry = new ToolRegistry();
    for (const tool of mcp.tools) registry.register(tool);
    expect(flagged(registry.schemas())).toEqual(["files_a", "files_b"]);
  });

  it("defers only the listed server tool names, before the name prefix", async () => {
    const mcp = await connectOmegaMcpServers([{ name: "files", command: "x", deferLoading: ["b"] }], { clientFactory: () => fake(["a", "b"]) });
    expect(mcp.servers[0]?.status).toBe("connected");
    expect(flagged(mcp.tools)).toEqual(["files_b"]);
    const registry = new ToolRegistry();
    for (const tool of mcp.tools) registry.register(tool);
    expect(flagged(registry.schemas())).toEqual(["files_b"]);
  });

  it("reports a bad value from code as a failed server that names it", async () => {
    const mcp = await connectOmegaMcpServers([{ name: "files", command: "x", deferLoading: "all" as never }], { clientFactory: () => fake(["a"]) });
    expect(mcp.servers[0]).toMatchObject({ name: "files", status: "failed" });
    expect(mcp.servers[0]?.error).toMatch(/MCP server "files": deferLoading must be/);
    expect(mcp.tools).toEqual([]);
  });

  it("(control) without the field no tool is deferred", async () => {
    const mcp = await connectOmegaMcpServers([{ name: "files", command: "x" }], { clientFactory: () => fake(["a", "b"]) });
    expect(mcp.tools).toHaveLength(2);
    expect(mcp.tools.some((tool) => Object.hasOwn(tool, "deferLoading"))).toBe(false);
    const registry = new ToolRegistry();
    for (const tool of mcp.tools) registry.register(tool);
    expect(flagged(registry.schemas())).toEqual([]);
  });
});

describe("mcp registry deferLoading", () => {
  const allow = [{ id: "docs", name: "Docs", description: "d", transport: "stdio" as const, command: "x" }];

  it("defers every tool with deferLoading: true", async () => {
    const registry = new ToolRegistry();
    const result = await connectAndRegisterMcpServer("docs", registry, { allowlist: allow, client: fake(["a", "b"]), deferLoading: true });
    expect(flagged(result.tools)).toEqual(["docs.a", "docs.b"]);
    expect(flagged(registry.schemas())).toEqual(["docs.a", "docs.b"]);
  });

  it("defers only the listed server tool names", async () => {
    const registry = new ToolRegistry();
    const result = await connectAndRegisterMcpServer("docs", registry, { allowlist: allow, client: fake(["a", "b"]), deferLoading: ["a"] });
    expect(flagged(result.tools)).toEqual(["docs.a"]);
    expect(flagged(registry.schemas())).toEqual(["docs.a"]);
  });

  it("names the server for a bad value, before any client is used", async () => {
    await expect(connectAndRegisterMcpServer("docs", new ToolRegistry(), { allowlist: allow, client: fake(["a"]), deferLoading: [1] as never }))
      .rejects.toThrow(/MCP server "docs": deferLoading must be/);
  });

  it("(control) without the option no tool is deferred", async () => {
    const registry = new ToolRegistry();
    const result = await connectAndRegisterMcpServer("docs", registry, { allowlist: allow, client: fake(["a", "b"]) });
    expect(result.tools.some((tool) => Object.hasOwn(tool, "deferLoading"))).toBe(false);
    expect(flagged(registry.schemas())).toEqual([]);
  });
});
