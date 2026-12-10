// The MCP section of the OpenAI page: the provider sends the `mcp` tool with the token in the body.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mcpProvider } from "./openai-mcp.ts";

test("openai mcp: the page's provider sends the mcp tool entry", async () => {
  let body: Record<string, unknown> = {};
  const provider = mcpProvider(async (_url, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ id: "r", model: "m", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] });
  });
  await provider.generate({ agent: { id: "a", name: "A", instructions: "x", model: "m" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] });
  assert.deepEqual(body.tools, [{
    type: "mcp", server_label: "docs", server_url: "https://mcp.example.com/sse", allowed_tools: ["search"],
    require_approval: { never: { tool_names: ["search"] } }, authorization: "token-from-your-secret-store"
  }]);
});
