import type { ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createDeferredToolsProvider } from "./deferred-tools-provider.js";
import {
  chatSurfaceOperatorToolNames,
  MCP_SMART_ROUTING_TOOL_THRESHOLD,
} from "./mcp-tool-selection.js";
import { chatToolSurfaceVisibleTools, resolveChatToolSurface } from "./tool-surface.js";

const tool = (name: string): ToolDefinition => ({
  name,
  description: `Does ${name}.`,
  inputSchema: { type: "object" },
  async execute() {
    return {};
  },
});
const OWN = ["shell", "file_read", "file_write", "tool_search"].map(tool);
const forged = (count: number) =>
  Array.from({ length: count }, (_, index) => tool(`saved_tool_${index + 1}`));

/** The surface of a chat with these saved tools, as both chats build it. */
function surfaceWith(saved: readonly ToolDefinition[], oneShot: boolean) {
  const tools = [...OWN, ...saved];
  const alwaysVisibleToolNames = chatSurfaceOperatorToolNames({
    mcpToolNames: [],
    forgedToolNames: saved.map(({ name }) => name),
  });
  return {
    tools,
    surface: resolveChatToolSurface({ env: {}, tools, oneShot, alwaysVisibleToolNames }),
  };
}

describe.each([
  ["a chat", false],
  ["a one-shot run", true],
] as const)("tools that the person forged and saved, in %s", (_name, oneShot) => {
  it("stand in each request up to the limit", () => {
    const saved = forged(MCP_SMART_ROUTING_TOOL_THRESHOLD),
      { tools, surface } = surfaceWith(saved, oneShot);
    expect(chatToolSurfaceVisibleTools(surface, tools).map(({ name }) => name)).toEqual(
      expect.arrayContaining(saved.map(({ name }) => name)),
    );
  });

  it("wait behind tool_search above it, and the search itself is there", () => {
    const { tools, surface } = surfaceWith(forged(MCP_SMART_ROUTING_TOOL_THRESHOLD + 1), oneShot);
    const shown = chatToolSurfaceVisibleTools(surface, tools).map(({ name }) => name);
    expect(shown.filter((name) => name.startsWith("saved_tool_"))).toEqual([]);
    expect(shown).toContain("tool_search");
  });

  it("come into the request once the search has found them, and only those", async () => {
    const { tools, surface } = surfaceWith(forged(20), oneShot),
      sent: string[][] = [];
    const inner: ModelProvider = {
      id: "m",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        sent.push(request.tools.map(({ name }) => name));
        return { content: "ok" };
      },
    };
    const provider = createDeferredToolsProvider(inner, surface);
    const request = (messages: unknown[]) =>
      ({
        agent: {
          id: "omega-chat",
          name: "Omega",
          instructions: "Help.",
          model: "m",
          tools: tools.map(({ name }) => name),
        },
        messages,
        tools,
      }) as unknown as ModelRequest;
    const ask = { role: "user", content: "Convert the invoice file with my own tool." };
    await provider.generate(request([ask]));
    await provider.generate(
      request([
        ask,
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "s1", name: "tool_search", arguments: { query: "invoice" } }],
        },
        {
          role: "tool",
          toolCallId: "s1",
          name: "tool_search",
          content: JSON.stringify({
            tools: [
              {
                name: "saved_tool_7",
                description: "Does saved_tool_7.",
                inputSchema: { type: "object" },
              },
            ],
          }),
        },
      ]),
    );
    const saved = (names: readonly string[] | undefined) =>
      names?.filter((name) => name.startsWith("saved_tool_"));
    expect(saved(sent[0])).toEqual([]);
    expect(saved(sent[1])).toEqual(["saved_tool_7"]);
  });
});
