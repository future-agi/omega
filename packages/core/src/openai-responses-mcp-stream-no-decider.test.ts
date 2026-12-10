import { describe, expect, it, vi } from "vitest";
import { OpenAIResponsesMcpApprovalRequiredError, StructuredResponsesProvider, type ModelRequest, type StructuredResponsesOptions } from "./index.js";

// A streamed call that meets a remote MCP approval request with no decider approves nothing and says how to decide:
// approveTool on runAgent, mcpApproval on the provider, or a non-streamed run. An injected fetch; no network.

const REQUEST: ModelRequest = { agent: { id: "mcp", name: "Mcp", instructions: "Answer.", model: "test" }, messages: [{ role: "user", content: "Roll a die." }], modalities: ["text"] };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}" };
const EVENTS = [
  { type: "response.created", response: { id: "resp_1", model: "test", status: "in_progress", output: [] } },
  { type: "response.output_item.added", output_index: 0, item: { ...ASK } },
  { type: "response.output_item.done", output_index: 0, item: ASK },
  { type: "response.completed", response: { id: "resp_1", model: "test", status: "completed", output: [ASK], usage: { input_tokens: 5, output_tokens: 2 } } }
];

describe("a streamed remote MCP approval request with no decider", () => {
  it("names approveTool, mcpApproval and streaming: \"off\" as the ways to decide, and sends no approval round", async () => {
    const fetch = vi.fn(async () => new Response(EVENTS.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } }));
    const provider = new StructuredResponsesProvider({
      id: "test", model: "test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, retry: false,
      mcpServers: [{ label: "dice", url: "https://mcp.example.test/sse", requireApproval: "always" }]
    } as StructuredResponsesOptions);
    let error: unknown;
    try { for await (const _event of provider.stream(REQUEST)) void _event; } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(OpenAIResponsesMcpApprovalRequiredError);
    expect((error as Error).message).toContain("pass approveTool to runAgent (or set mcpApproval) to decide remote MCP calls, or set streaming: \"off\"");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
