// integrations/models/openai-compatible, "Run it on your machine": openai-compatible-local.ts runs
// its four steps over real HTTP against a Chat Completions server on 127.0.0.1. This checks what the
// script sends and prints. The same steps against Ollama's real /v1 are
// packages/core/src/openai-compatible-local.live.test.ts, and through a LiteLLM proxy
// packages/core/src/openai-compatible-litellm.live.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startChatServer } from "../im1/local-server.ts";
import { main } from "./openai-compatible-local.ts";

const REPLIES = [
  { text: "Lisbon is the capital of Portugal." },
  { toolCalls: [{ id: "call_1", name: "get_order_status", arguments: { orderId: "A-1001" } }] },
  { text: "Order A-1001 has shipped." },
  { text: "Red is a primary colour." },
  { text: '{"city":"Lisbon","country":"Portugal"}' }
];

async function run(apiKey?: string) {
  const server = await startChatServer(REPLIES);
  try {
    const output = await main(server.baseUrl, "qwen2.5:0.5b", apiKey);
    return { output, requests: server.requests };
  } finally {
    await server.close();
  }
}

test("prints one line per step, from what the server returned", async () => {
  const { output } = await run();
  assert.equal(output.lines[0], "chat: Lisbon is the capital of Portugal.");
  assert.equal(output.lines[1], 'tool calls: get_order_status {"orderId":"A-1001"}');
  assert.equal(output.lines[2], "tool answer: Order A-1001 has shipped.");
  assert.match(output.lines[3]!, /^stream: \d+ text deltas: Red is a primary colour\.$/);
  assert.ok(output.deltas > 1);
  assert.equal(output.lines[4], 'structured: {"city":"Lisbon","country":"Portugal"}');
});

test("every request posts to /v1/chat/completions at temperature 0, with no key", async () => {
  const { requests } = await run();
  assert.equal(requests.length, 5);
  for (const request of requests) {
    assert.equal(request.path, "/v1/chat/completions");
    assert.equal(request.body.model, "qwen2.5:0.5b");
    assert.equal(request.body.temperature, 0);
    assert.equal(request.headers.authorization, undefined);
  }
});

test("the structured step sends the schema as response_format json_schema", async () => {
  const { requests } = await run();
  assert.deepEqual(requests.map((request) => request.body.response_format !== undefined), [false, false, false, false, true]);
  const format = requests[4]!.body.response_format as { type: string; json_schema: { schema: { properties: Record<string, unknown> } } };
  assert.equal(format.type, "json_schema");
  assert.deepEqual(Object.keys(format.json_schema.schema.properties), ["city", "country"]);
});

test("a key, as a LiteLLM proxy wants, is sent as a bearer token", async () => {
  const { requests } = await run("sk-placeholder");
  assert.equal(requests[0]!.headers.authorization, "Bearer sk-placeholder");
});
