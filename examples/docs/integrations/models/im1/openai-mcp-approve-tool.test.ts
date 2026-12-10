// The approveTool part of the OpenAI page's MCP section: the run's approveTool decides each remote MCP approval.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./openai-mcp-approve-tool.ts";

test("openai mcp: approveTool is asked about mcp:docs/search and its answer goes back to the API", async () => {
  const bodies: Record<string, unknown>[] = [];
  const result = await main(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const output = bodies.length === 1
      ? [{ type: "mcp_approval_request", id: "mcpr_1", server_label: "docs", name: "search", arguments: "{\"query\":\"rotate key\"}" }]
      : [{ type: "mcp_call", id: "mcp_1", server_label: "docs", name: "search", arguments: "{\"query\":\"rotate key\"}", output: "Settings > Keys" },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "Open Settings, then Keys." }] }];
    return Response.json({ id: `r${bodies.length}`, model: "gpt-5.4", status: "completed", output });
  });
  assert.deepEqual(result.asked, ["mcp:docs/search {\"query\":\"rotate key\"}"]);
  const input = bodies[1]!.input as Record<string, unknown>[];
  assert.deepEqual(input.filter((item) => item.type === "mcp_approval_response"), [{ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: true }]);
  assert.equal(result.content, "Open Settings, then Keys.");
  assert.deepEqual(result.mcpCalls, [{ server: "docs", tool: "search", isError: false }]);
});
