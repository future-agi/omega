// The "From a model string" section of the OpenAI page: createProviderFromModel sends the MCP and background options.
import assert from "node:assert/strict";
import { test } from "node:test";
import { backgroundFromModel, mcpFromModel } from "./openai-from-model.ts";

const request = { agent: { id: "a", name: "A", instructions: "x", model: "m" }, messages: [{ role: "user" as const, content: "hi" }], tools: [], modalities: ["text" as const] };
const done = { id: "r", model: "m", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] };

test("openai from model: mcpServers reach the request as the mcp tool", async () => {
  let body: Record<string, unknown> = {};
  await mcpFromModel(async (_url, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json(done);
  }).generate(request);
  assert.deepEqual(body.tools, [{
    type: "mcp", server_label: "docs", server_url: "https://mcp.example.com/sse", require_approval: "always", authorization: "token-from-your-secret-store"
  }]);
});

test("openai from model: background sends background and store", async () => {
  let body: Record<string, unknown> = {};
  await backgroundFromModel(async (_url, init) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json(done);
  }).generate(request);
  assert.equal(body.background, true);
  assert.equal(body.store, true);
});
