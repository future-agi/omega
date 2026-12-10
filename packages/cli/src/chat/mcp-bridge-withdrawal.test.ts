import type { McpClient, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bridge from "./mcp-bridge.js";
import { DEFAULT_MCP_SUPERVISOR_POLICY, McpProcessSupervisor } from "./mcp-supervisor.js";

const server = { name: "github", command: "fake-mcp", trusted: true };
const ctx = { runId: "r", agentId: "a", turn: 1 };
type Availability = (context: typeof ctx) => boolean | Promise<boolean>;

async function load(disabledTools?: string[]) {
  const callTool = vi.fn<McpClient["callTool"]>(async () => ({ content: [{ type: "text", text: "result" }] }));
  const client: McpClient = {
    async listTools() { return [{ name: "search", inputSchema: { type: "object" } }]; },
    callTool
  };
  const result = await bridge.loadChatMcpTools([
    { ...server, ...(disabledTools === undefined ? {} : { disabledTools }) }
  ], { mcpClientFactory: () => client });
  return { ...result, callTool };
}

function availability(tool: ToolDefinition & { readonly isAvailable?: Availability }) {
  expect(Object.hasOwn(tool, "isAvailable"), "bridged tools must expose their own availability predicate").toBe(true);
  expect(typeof tool.isAvailable).toBe("function");
  return tool.isAvailable?.(ctx);
}

describe("live MCP bridge availability", () => {
  beforeEach(bridge.resetMcpLiveGateForTests);
  afterEach(bridge.resetMcpLiveGateForTests);

  it("withholds a dead server's tools but offers them when ready or unknown", async () => {
    // Keep this import loadable before the seam lands, so a missing seam fails an assertion.
    const { setMcpServerStateReader } = bridge as typeof bridge & {
      setMcpServerStateReader?: (reader: ((serverName: string) => string | undefined) | undefined) => void;
    };
    expect(typeof setMcpServerStateReader).toBe("function");
    const { tools: [tool], diagnostics } = await load();
    expect(tool?.name).toBe("github_search");
    let state: string | undefined = "dead";
    const reader = vi.fn((_serverName: string) => state);
    setMcpServerStateReader?.(reader);
    expect(await availability(tool!)).toBe(false);
    expect(reader).toHaveBeenCalledWith("github");
    expect(bridge.mcpBridgeToolOutages(diagnostics)).toEqual([{ server: "github", state: "dead", withheldTools: ["github_search"] }]);
    state = "restarting";
    expect(await availability(tool!)).toBe(false);
    expect(bridge.mcpBridgeToolOutages(diagnostics)).toEqual([{ server: "github", state: "restarting", withheldTools: ["github_search"] }]);
    state = "ready";
    expect(await availability(tool!)).toBe(true);
    expect(bridge.mcpBridgeToolOutages(diagnostics)).toEqual([]);
    state = undefined;
    expect(await availability(tool!)).toBe(true);
  });

  it("withholds live-disabled tools and preserves the exact call-time refusal", async () => {
    const { tools: [tool], callTool } = await load();
    expect(tool?.name).toBe("github_search");
    bridge.markMcpServerDisabledLive("github");
    expect(() => tool!.execute({}, {} as ToolExecutionContext)).toThrow(
      new Error('MCP server "github" is disabled — /mcp enable github re-loads it.')
    );
    expect(callTool).not.toHaveBeenCalled();
    expect(await availability(tool!)).toBe(false);
  });

  it("withholds an existing tool definition after live deselection", async () => {
    const { tools: [kept] } = await load();
    expect(kept?.name).toBe("github_search");
    const rebridged = await load(["search"]);
    expect(rebridged.tools).toEqual([]);
    expect(await availability(kept!)).toBe(false);
  });

  it("uses the latest client's availability from an earlier tool definition", async () => {
    const { tools: [kept], callTool } = await load();
    expect(await availability(kept!)).toBe(true);
    const transportError = new Error("MCP stdio server stdout closed.");
    callTool.mockRejectedValueOnce(transportError);
    await expect(kept!.execute({}, {} as ToolExecutionContext)).rejects.toThrow(transportError);
    expect(await availability(kept!)).toBe(false);

    const fresh = await load();
    expect(await availability(kept!)).toBe(true);
    fresh.callTool.mockRejectedValueOnce(transportError);
    await expect(kept!.execute({}, {} as ToolExecutionContext)).rejects.toThrow(transportError);
    expect(await availability(kept!)).toBe(false);
  });

  it("keeps a server ready when a tool error contains transport wording mid-sentence", async () => {
    const supervisor = new McpProcessSupervisor();
    supervisor.observeReady(server.name, 1);
    bridge.setMcpServerStateReader((name) => supervisor.lifecycle(name)?.state);
    bridge.setMcpRuntimeFailureSink((name, error) => supervisor.observeRuntimeFailure(name, error));
    const { tools: [tool], callTool } = await load();
    const error = new Error("The incident report says the server exited with code 1.");
    expect(await availability(tool!)).toBe(true);

    for (let i = 0; i < DEFAULT_MCP_SUPERVISOR_POLICY.maxStrikes; i++) {
      callTool.mockRejectedValueOnce(error);
      await expect(tool!.execute({}, {} as ToolExecutionContext)).rejects.toThrow(error);
    }

    expect.soft(supervisor.lifecycle(server.name)?.state, "tool errors must not trip the circuit breaker").toBe("ready");
    expect.soft(await availability(tool!), "the server tool stays eligible for an offer").toBe(true);
  });

  const invalidStdioJson = 'Invalid MCP JSON-RPC message: Unexpected token \'o\', "not json at all" is not valid JSON';

  it.each([
    "MCP stdio server exited with code 1 signal null.",
    "MCP stdio server stdin closed.",
    "MCP stdio server stdout closed.",
    "MCP stdio server stdin is not writable.",
    "MCP stdio client is not started.",
    "MCP stdio response buffer limit exceeded.",
    invalidStdioJson,
    "MCP request timed out: tools/call",
    "MCP HTTP request timed out.",
    "MCP HTTP request failed.",
    "MCP HTTP request failed with status 503.",
    "MCP HTTP redirects are disabled.",
    "MCP HTTP server returned no JSON-RPC response for tools/call.",
    "MCP HTTP server returned a malformed JSON-RPC response for tools/call.",
    "MCP HTTP server returned a malformed JSON-RPC error for tools/call.",
    "MCP HTTP notification response contained an unexpected body.",
    "MCP HTTP response has an unsupported content type.",
    "MCP HTTP response has an invalid content length.",
    "MCP HTTP response exceeds the 32-byte limit.",
    "MCP HTTP response exceeds the 1048576-byte limit.",
    "MCP HTTP response contained an invalid session identifier.",
    "MCP HTTP response contained invalid JSON.",
    "MCP HTTP response contained invalid UTF-8.",
    "MCP SSE response contained an unsupported event type.",
    "MCP SSE response contained a malformed event.",
    "MCP SSE response contained a malformed JSON-RPC event.",
    "MCP SSE response contained invalid UTF-8.",
    "spawn fake-mcp ENOENT",
    "spawn fake-mcp EACCES",
    "spawn fake-mcp EAGAIN",
    "spawn fake-mcp ENOMEM",
    "spawn fake-mcp EMFILE",
    "spawn fake-mcp ENFILE",
    "spawn fake-mcp ENOSPC",
    "connect ECONNREFUSED 127.0.0.1:8080",
    "read ECONNRESET",
    "connect ETIMEDOUT 127.0.0.1:8080",
    "write EPIPE",
    "getaddrinfo ENOTFOUND example.test",
    "getaddrinfo EAI_AGAIN example.test",
    "write after end",
    "Cannot call write after a stream was destroyed",
    "socket hang up",
    "NetworkError when attempting to fetch resource.",
    "fetch failed",
    "Failed to fetch"
  ])("counts %s as a strike only when anchored", async (message) => {
    const supervisor = new McpProcessSupervisor();
    supervisor.observeReady(server.name, 1);
    const sink = vi.fn((name: string, error: string) => supervisor.observeRuntimeFailure(name, error));
    bridge.setMcpRuntimeFailureSink(sink);
    const { tools: [tool], callTool } = await load();

    const toolError = new Error(`The incident report says: ${message}`);
    callTool.mockRejectedValueOnce(toolError);
    await expect(tool!.execute({}, {} as ToolExecutionContext)).rejects.toThrow(toolError);
    expect(sink).not.toHaveBeenCalled();

    const transportError = new Error(message);
    callTool.mockRejectedValueOnce(transportError);
    await expect(tool!.execute({}, {} as ToolExecutionContext)).rejects.toThrow(transportError);
    const diagnostic = message === invalidStdioJson ? "Invalid MCP JSON-RPC message." : message;
    expect(sink).toHaveBeenCalledExactlyOnceWith(server.name, diagnostic);
    expect(supervisor.lifecycle(server.name)?.consecutiveFailures).toBe(1);
  });

  it.each([
    "MCP stdio client closed.",
    "MCP stdio client closed during initialize.",
    "MCP HTTP connection was closed.",
    "MCP HTTP session changed during tool discovery.",
    "MCP client closed while asking for input.",
    "MCP request was cancelled: tools/call",
    "MCP HTTP request was cancelled.",
    "MCP HTTP request failed with status 404.",
    "MCP HTTP request failed with status 429.",
    "MCP HTTP error (tools/call): read ECONNRESET",
    "MCP HTTP response exceeds the 32-byte limit. Consult the incident report."
  ])("does not count %s as a strike", async (message) => {
    const sink = vi.fn();
    bridge.setMcpRuntimeFailureSink(sink);
    const { tools: [tool], callTool } = await load();
    callTool.mockRejectedValueOnce(new Error(message));
    await expect(tool!.execute({}, {} as ToolExecutionContext)).rejects.toThrow(message);
    expect(sink).not.toHaveBeenCalled();
  });

  it("reports an authentication failure as reauth rather than a strike", async () => {
    const sink = vi.fn();
    bridge.setMcpRuntimeFailureSink(sink);
    const { tools: [tool], callTool } = await load();
    callTool.mockRejectedValueOnce(new Error("MCP HTTP request failed with status 401."));
    await expect(tool!.execute({}, {} as ToolExecutionContext)).resolves.toMatchObject({ status: "needs_reauth" });
    expect(sink).not.toHaveBeenCalled();
  });

  it("re-offers the same tool definition after a supervised server recovers", async () => {
    const supervisor = new McpProcessSupervisor();
    supervisor.observeReady(server.name, 1);
    bridge.setMcpServerStateReader((name) => supervisor.lifecycle(name)?.state);
    const { tools: [tool] } = await load();
    expect(await availability(tool!)).toBe(true);

    for (let i = 0; i < DEFAULT_MCP_SUPERVISOR_POLICY.maxStrikes; i++) {
      supervisor.observeRuntimeFailure(server.name, "MCP stdio server exited with code 1 signal null.");
    }
    expect(supervisor.lifecycle(server.name)?.state).toBe("dead");
    expect(await availability(tool!)).toBe(false);

    supervisor.observeAttempt(server.name);
    supervisor.observeReady(server.name, 1);
    expect(supervisor.lifecycle(server.name)?.state).toBe("ready");
    expect(await availability(tool!)).toBe(true);
  });
});
