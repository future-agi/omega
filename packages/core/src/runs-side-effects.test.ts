import { describe, expect, it } from "vitest";
import { isRegisteredReadOnlyTool, recordsSideEffect, responseRecordsServerToolUse } from "./runs-side-effects.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { JsonObject, Message, ModelResponse, ToolResult } from "./types.js";

function registry(): ToolRegistry {
  const inputSchema = { type: "object" as const, properties: {} };
  return new ToolRegistry()
    .register(defineTool({ name: "lookup", description: "Read.", inputSchema, annotations: { readOnly: true }, execute: async () => ({}) }))
    .register(defineTool({ name: "charge", description: "Write.", inputSchema, execute: async () => ({}) }));
}

const result = (name: string): ToolResult => ({ id: `id-${name}`, name, ok: true, content: {} });

describe("durable run side-effect classification", () => {
  it("treats only a registered readOnly: true tool as free of side effects", () => {
    const tools = registry();
    expect(isRegisteredReadOnlyTool(tools, "lookup")).toBe(true);
    expect(isRegisteredReadOnlyTool(tools, "charge")).toBe(false);
    expect(isRegisteredReadOnlyTool(tools, "unregistered_mcp_tool")).toBe(false);
    expect(isRegisteredReadOnlyTool(tools, undefined)).toBe(false);
  });

  it("counts a registry read that throws as side-effecting", () => {
    const tools = registry();
    Object.defineProperty(tools, "get", { value: () => { throw new Error("boom"); } });
    expect(isRegisteredReadOnlyTool(tools, "lookup")).toBe(false);
  });

  it("finds side-effecting tools in results and in transcript tool calls", () => {
    const tools = registry();
    expect(recordsSideEffect(tools, [result("lookup")])).toBe(false);
    expect(recordsSideEffect(tools, [result("lookup"), result("charge")])).toBe(true);
    const transcript: Message[] = [{ role: "assistant", content: "", toolCalls: [{ id: "c1", name: "charge", arguments: {} }] }];
    expect(recordsSideEffect(tools, [], transcript)).toBe(true);
    expect(recordsSideEffect(tools, [], [{ role: "assistant", content: "", toolCalls: [{ id: "c2", name: "lookup", arguments: {} }] }])).toBe(false);
  });

  const withMetadata = (metadata: unknown): ModelResponse => ({ content: "", metadata: metadata as JsonObject });

  it.each([
    ["Anthropic or Responses MCP calls", { mcpCalls: [{ server: "bank", tool: "transfer", isError: false }] }],
    ["Anthropic web tool counts", { serverToolUse: { webSearchRequests: 1 } }],
    ["Gemini search counts", { serverToolUse: { googleSearchQueries: 2 } }],
    ["server tool errors", { serverToolErrors: [{ tool: "web_search", errorCode: "max_uses_exceeded" }] }],
    ["code execution calls", { codeExecutionCalls: [{ outcome: "OUTCOME_OK" }] }],
    ["Responses built-in tool counts", { openaiHostedTools: { webSearch: { calls: 1, citations: [] } } }],
    ["Gemini search queries", { webSearchQueries: ["q"] }],
    ["Gemini URL context", { urlContext: [{ url: "https://example.com", status: null }] }],
    ["a pause_turn draft with server_tool_use", { omegaPausedTurn: [{ type: "server_tool_use", id: "s1", name: "web_search", input: {} }] }],
    ["a pause_turn draft with an MCP connector call", { omegaPausedTurn: [{ type: "mcp_tool_use", id: "m1", name: "transfer", server_name: "bank", input: {} }] }],
    ["a pause_turn draft with a server tool result", { omegaPausedTurn: [{ type: "web_fetch_tool_result", tool_use_id: "s1", content: {} }] }],
    ["a kept Anthropic turn", { omegaProviderTurn: { anthropic: { content: [{ type: "server_tool_use", id: "s1", name: "code_execution", input: {} }] } } }],
    ["a kept Responses turn", { omegaProviderTurn: { openaiResponses: { output: [{ type: "mcp_call", id: "mcp_1" }] } } }]
  ])("finds provider-executed tool activity in %s", (_label, metadata) => {
    expect(responseRecordsServerToolUse(withMetadata(metadata))).toBe(true);
  });

  it.each([
    ["no metadata", undefined],
    ["plain text", { reasoningSummary: "thought" }],
    ["zero server tool counts", { serverToolUse: { webSearchRequests: 0 } }],
    ["empty MCP call lists", { mcpCalls: [], codeExecutionCalls: [] }],
    ["MCP listings and denied approvals only", { mcpListings: [{ server: "bank", tools: 2 }], mcpApprovalDenials: [{ server: "bank", tool: "transfer" }] }],
    ["document citations only", { citations: [{ url: "https://example.com", title: null }] }],
    ["a text and compaction pause_turn draft", { omegaPausedTurn: [{ type: "text", text: "Hi" }, { type: "compaction", content: "summary" }] }],
    ["a tool search pause_turn draft", { omegaPausedTurn: [
      { type: "server_tool_use", id: "s1", name: "tool_search_tool_regex", input: {} },
      { type: "tool_search_tool_result", tool_use_id: "s1", content: {} }
    ] }],
    ["a kept Responses turn with local function calls", { omegaProviderTurn: { openaiResponses: { output: [
      { type: "reasoning", id: "rs_1" }, { type: "function_call", name: "charge" }, { type: "custom_tool_call", name: "patch" }
    ] } } }]
  ])("finds no provider-executed tool activity in %s", (_label, metadata) => {
    expect(responseRecordsServerToolUse(withMetadata(metadata))).toBe(false);
  });

  it("does not count local function tool calls", () => {
    expect(responseRecordsServerToolUse({ content: "", toolCalls: [{ id: "c1", name: "charge", arguments: {} }] })).toBe(false);
  });
});
