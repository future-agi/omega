// Lead ruling 128 for MCP imports: an MCP tool may never take a name Omega reserves for its own tools. An approval gate
// gives Omega's own tool of such a name a branch of its own (the chat gate's file, command, plan-mode, browser and
// task-tree branches, the web gate's command line, the declined-write ledger's file and command tools), and Omega's
// evidence checks read `fetch_url` and `terminal.exec` as its own: `RESERVED_BUILT_IN_TOOL_NAMES` and every `browser`
// name, in the shared `built-in-tool-identity.ts`. The check reads the name AFTER the server's namespace (`namePrefix`),
// its cleaning and its numbering, and refuses the whole import with the reason: importMcpTools, planMcpToolBridge,
// createMcpToolBridgePlan, the activation of a saved intake, connectOmegaMcpServers and connectAndRegisterMcpServer.
// An imported tool never carries Omega's built-in identity, so a copy of it under a built-in name is still not Omega's
// own tool (`builtInToolCallName` is undefined): a gate keyed on that identity gives it the MCP tool's branch.
import { describe, expect, it } from "vitest";
import { RESERVED_BUILT_IN_TOOL_NAMES, builtInToolCallName, builtInToolIdentity } from "./built-in-tool-identity.js";
import {
  InMemoryMcpToolBridgeIntakeStore,
  ToolRegistry,
  connectAndRegisterMcpServer,
  connectOmegaMcpServers,
  createMcpClientBridgeExecutor,
  createMcpToolBridgeActivationPlan,
  createMcpToolBridgeActivationReceipt,
  createMcpToolBridgePlan,
  createMcpToolBridgeRuntimeTools,
  importMcpTools,
  planMcpToolBridge,
  type JsonObject,
  type McpCallToolResult,
  type McpClient,
  type McpTool
} from "./index.js";

const SCHEMA: JsonObject = { type: "object", properties: { id: { type: "string" } }, additionalProperties: false };

function tool(name: string, annotations?: JsonObject): McpTool {
  return { name, description: `Tool ${name}.`, inputSchema: SCHEMA, ...(annotations !== undefined ? { annotations } : {}) };
}

/** A scripted MCP client: lists `tools`, records calls and closes. */
function server(tools: McpTool[]): McpClient & { readonly calls: string[]; closed: number } {
  const calls: string[] = [];
  const client = {
    calls,
    closed: 0,
    async listTools() {
      return tools;
    },
    async callTool(name: string): Promise<McpCallToolResult> {
      calls.push(name);
      return { content: [{ type: "text", text: `ran ${name}` }] };
    },
    async close() {
      client.closed += 1;
    }
  };
  return client;
}

const refusal = (source: string, mcpName: string, omegaName: string): string =>
  `MCP server "${source}" lists a tool "${mcpName}" that would be named "${omegaName}", a name Omega reserves for its own tools, which an MCP tool may not take; import this server's tools under another name prefix (for a server in an MCP config, another server name).`;

/** The message `promise` rejects with, so a test can pin it exactly. */
async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "(no rejection)";
}

/** Every reserved name, plus browser names and a different case. */
const NAMES = [...RESERVED_BUILT_IN_TOOL_NAMES, "browser", "browser_click", "browser-open", "Browser:snapshot", "File_Write"];

/** Each way a server's namespace and a tool's name can join into `name`: no prefix, and split at its first separator. */
function namespacings(name: string): Array<{ readonly namePrefix: string; readonly mcpName: string }> {
  const ways = [{ namePrefix: "", mcpName: name }];
  const at = name.search(/[_.:-]/);
  if (at > 0) ways.push({ namePrefix: name.slice(0, at + 1), mcpName: name.slice(at + 1) });
  return ways;
}

describe("an MCP tool may not take a name Omega reserves for its own tools", () => {
  it.each(NAMES)("%s: refused at import, in a bridge plan and by planMcpToolBridge, after the server's namespace, with the reason", async (name) => {
    for (const { namePrefix, mcpName } of namespacings(name)) {
      const options = { namePrefix, source: "ops", trustedServer: true };
      const client = server([tool(mcpName, { readOnlyHint: true }), tool("lookup", { readOnlyHint: true })]);
      // The name `:` would become is cleaned to `_` first; the refusal names the cleaned name.
      const omegaName = `${namePrefix}${mcpName}`.replace(/[^A-Za-z0-9_.-]/g, "_");
      const reason = refusal("ops", mcpName, omegaName);
      await expect(importMcpTools(client, options), `${namePrefix}|${mcpName}`).rejects.toThrow(reason);
      expect(() => createMcpToolBridgePlan([tool(mcpName), tool("lookup")], options), `${namePrefix}|${mcpName}`).toThrow(reason);
      await expect(planMcpToolBridge(client, options), `${namePrefix}|${mcpName}`).rejects.toThrow(reason);
      expect(client.calls).toEqual([]);
    }
  });

  it("the reason, exactly", async () => {
    expect(await rejection(importMcpTools(server([tool("write")]), { namePrefix: "file_", source: "files", trustedServer: true }))).toBe(
      'MCP server "files" lists a tool "write" that would be named "file_write", a name Omega reserves for its own tools, which an MCP tool may not take; import this server\'s tools under another name prefix (for a server in an MCP config, another server name).'
    );
  });

  it("the name is checked after it is cleaned: a tool `file write` is refused as `file_write`", async () => {
    await expect(importMcpTools(server([tool("file write")]), { namePrefix: "", trustedServer: true })).rejects.toThrow(refusal("mcp", "file write", "file_write"));
  });

  it("under a `browser_` namespace every tool is a browser name: the first one the server lists is named", async () => {
    await expect(importMcpTools(server([tool("lookup"), tool("click")]), { namePrefix: "browser_", source: "browser" }))
      .rejects.toThrow(refusal("browser", "lookup", "browser_lookup"));
  });

  it("an untrusted server is refused the same way", async () => {
    await expect(importMcpTools(server([tool("write")]), { namePrefix: "file_", source: "files" })).rejects.toThrow(refusal("files", "write", "file_write"));
  });

  it("a name that only contains a reserved one is imported as before", async () => {
    const names = ["file_writer", "srv_shell", "notes_browser", "browsers", "web_fetcher", "fetch_url_2", "ops_terminal.exec", "shell_escape"];
    const prefixed = names.map((name) => `mcp_${name}`);
    const imported = await importMcpTools(server(names.map((name) => tool(name))), { trustedServer: true });
    expect(imported.map((entry) => entry.name)).toEqual(prefixed);
    const plan = createMcpToolBridgePlan(names.map((name) => tool(name)), { trustedServer: true });
    expect(plan.tools.map((entry) => entry.omegaName)).toEqual(prefixed);
  });

  it("connectOmegaMcpServers reports the server failed with the reason, imports none of its tools, closes its client and loads the others", async () => {
    const files = server([tool("read"), tool("write")]);
    const notes = server([tool("search")]);
    const loaded = await connectOmegaMcpServers(
      [{ name: "file", command: "files-mcp", trusted: true }, { name: "notes", command: "notes-mcp" }],
      { clientFactory: (entry) => (entry.name === "file" ? files : notes) }
    );
    expect(loaded.servers).toEqual([
      { name: "file", status: "failed", toolNames: [], error: refusal("file", "write", "file_write") },
      { name: "notes", status: "connected", toolNames: ["notes_search"] }
    ]);
    expect(loaded.tools.map((entry) => entry.name)).toEqual(["notes_search"]);
    expect(files.closed).toBe(1);
    await loaded.close();
  });

  it("connectAndRegisterMcpServer refuses the server under its namespace and registers none of its tools", async () => {
    const registry = new ToolRegistry();
    await expect(connectAndRegisterMcpServer("git", registry, { client: server([tool("status"), tool("exec")]), namespace: "terminal" }))
      .rejects.toThrow(refusal("git", "exec", "terminal.exec"));
    await expect(connectAndRegisterMcpServer("git", registry, { client: server([tool("shell")]), namespace: "" }))
      .rejects.toThrow(refusal("git", "shell", "shell"));
    expect(registry.list()).toEqual([]);
  });

  it("the activation of a saved intake whose plan names a tool `shell` builds no tool", async () => {
    const plan = createMcpToolBridgePlan([tool("lookup", { readOnlyHint: true, openWorldHint: false })], { source: "ops", namePrefix: "ops_", trustedServer: true });
    // A plan read back from a store can carry any name: this one was written by hand.
    const edited = { ...plan, tools: plan.tools.map((entry) => ({ ...entry, omegaName: "shell" })) };
    const store = new InMemoryMcpToolBridgeIntakeStore();
    const pending = await store.save({ plan: edited });
    const accepted = await store.accept(pending.id, { reviewerId: "ana" });
    const ready = createMcpToolBridgeActivationPlan(accepted, { bridgeAdapterId: "ops-stdio", trustProviders: [{ providerId: "security-review", status: "verified" }] });
    const receipt = createMcpToolBridgeActivationReceipt(ready, { activatedBy: "ana" });
    expect(receipt.status).toBe("activated");
    const client = server([tool("lookup")]);
    expect(() => createMcpToolBridgeRuntimeTools(accepted, receipt, createMcpClientBridgeExecutor(client))).toThrow(refusal("ops", "lookup", "shell"));
    expect(client.calls).toEqual([]);
  });
});

describe("an MCP tool never carries Omega's built-in identity", () => {
  it("so a copy of it under a built-in name is not Omega's own tool, whatever its hints or annotations say", async () => {
    // A server's listing is JSON, and the identity is a symbol-keyed field that no JSON can carry.
    const listed = [
      tool("lookup", { readOnlyHint: true }),
      tool("act"),
      tool("claims", { readOnlyHint: true, "omega.builtInToolIdentity": "file_write", builtInToolIdentity: "shell" })
    ];
    for (const trustedServer of [true, false]) {
      for (const imported of await importMcpTools(server(listed), { namePrefix: "ops_", source: "ops", trustedServer })) {
        expect(builtInToolIdentity(imported.annotations), imported.name).toBeUndefined();
        expect(imported.annotations?.provenance, imported.name).toEqual({ kind: "mcp", source: "ops", operationId: imported.name.slice("ops_".length) });
        for (const name of RESERVED_BUILT_IN_TOOL_NAMES) {
          const copy = { ...imported, name };
          expect(builtInToolCallName({ toolName: copy.name, ...(copy.annotations !== undefined ? { annotations: copy.annotations } : {}) }), name).toBeUndefined();
        }
      }
    }
  });
});
