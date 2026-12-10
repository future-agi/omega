import { describe, expect, it, vi } from "vitest";
import { createMcpToolBridgePlan, importMcpTools, type McpClient } from "./mcp.js";
import { ToolRegistry } from "./tools.js";
import type { ToolExecutionContext } from "./types.js";

const catalogs = [
  ["repo/search", "repo_search", "repo_search_2"],
  ["repo_search_2", "repo/search", "repo_search"],
  ["repo_search_2", "repo_search_3", "repo/search", "repo_search"],
  ["repo/search", "repo_search", "repo_search_2", "repo_search_2", "repo/search"]
];

describe("W4-P1 MCP output name allocation", () => {
  for (const names of catalogs) {
    for (const namePrefix of ["", "server."]) {
      it(`registers and routes every tool in ${JSON.stringify(names)} with prefix ${JSON.stringify(namePrefix)}`, async () => {
        const callTool = vi.fn<McpClient["callTool"]>(async (name) => ({
          content: [{ type: "text", text: name }]
        }));
        const catalog = names.map((name) => ({ name, inputSchema: { type: "object" } }));
        const client: McpClient = { listTools: async () => catalog, callTool };
        const tools = await importMcpTools(client, { namePrefix });
        const registry = new ToolRegistry();

        // The BASE allocator returns duplicates and cannot register the complete catalog.
        expect(() => tools.forEach((tool) => registry.register(tool))).not.toThrow();
        expect(new Set(tools.map((tool) => tool.name)).size).toBe(names.length);
        expect(registry.list()).toHaveLength(names.length);
        for (const [index, tool] of tools.entries()) {
          const result = await registry.execute(tool.name, { callId: `call-${index}` }, {} as ToolExecutionContext);
          expect(result).toMatchObject({
            ok: true,
            content: { content: [{ type: "text", text: names[index] }] }
          });
          expect(callTool).toHaveBeenNthCalledWith(index + 1, names[index], {});
        }
      });

      it(`plans distinct bridge names for ${JSON.stringify(names)} with prefix ${JSON.stringify(namePrefix)}`, () => {
        const plan = createMcpToolBridgePlan(names.map((name) => ({ name })), { namePrefix });
        expect(plan.tools.map((tool) => tool.mcpName)).toEqual(names);
        expect(new Set(plan.tools.map((tool) => tool.omegaName)).size).toBe(names.length);
      });
    }
  }

  it("preserves existing names when the generated suffix is free", async () => {
    const client: McpClient = {
      listTools: async () => [{ name: "repo/search" }, { name: "repo_search" }, { name: "other" }],
      callTool: async () => ({})
    };
    const tools = await importMcpTools(client);
    expect(tools.map((tool) => tool.name)).toEqual(["mcp_repo_search", "mcp_repo_search_2", "mcp_other"]);
  });
});
