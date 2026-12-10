// integrations/models/ollama, "Run it on your machine": ollama-local.ts runs its four steps over
// real HTTP against a server on 127.0.0.1 that speaks Ollama's /api/chat. This checks what the
// script sends and prints. The same steps against a real `ollama serve` are
// packages/core/src/ollama-chat.live.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startOllamaServer, type OllamaTurn } from "../im3/ollama-server.ts";
import { main } from "./ollama-local.ts";

const TURNS: readonly OllamaTurn[] = [
  { chunks: [{ content: "Lisbon is the capital of Portugal." }], promptEvalCount: 30, evalCount: 8 },
  { chunks: [{ content: "", tool_calls: [{ function: { name: "get_order_status", arguments: { orderId: "A-1001" } } }] }], promptEvalCount: 160, evalCount: 20 },
  { chunks: [{ content: "Order A-1001 has shipped." }], promptEvalCount: 190, evalCount: 9 },
  { chunks: [{ content: "Red" }, { content: " is a primary" }, { content: " colour." }], promptEvalCount: 25, evalCount: 6 },
  { chunks: [{ content: '{"city":"Lisbon",' }, { content: '"country":"Portugal"}' }], promptEvalCount: 30, evalCount: 20 }
];

async function run() {
  const server = await startOllamaServer(TURNS);
  try {
    const output = await main(server.baseUrl, "qwen2.5:0.5b");
    return { output, requests: server.requests };
  } finally {
    await server.close();
  }
}

test("prints one line per step, from what the model returned", async () => {
  const { output } = await run();
  assert.deepEqual(output.lines, [
    "chat: Lisbon is the capital of Portugal.",
    'tool calls: get_order_status {"orderId":"A-1001"}',
    "tool answer: Order A-1001 has shipped.",
    "stream: 3 text deltas: Red is a primary colour.",
    'structured: {"city":"Lisbon","country":"Portugal"}',
    "usage (structured call): 30 input, 20 output tokens"
  ]);
});

test("every request goes to /api/chat with greedy sampling and the context window", async () => {
  const { requests } = await run();
  assert.equal(requests.length, 5);
  for (const request of requests) {
    assert.equal(request.path, "/api/chat");
    assert.equal(request.body.model, "qwen2.5:0.5b");
    assert.equal(request.authorization, undefined);
    assert.deepEqual(request.body.options, { temperature: 0, seed: 7, num_ctx: 4096 });
  }
});

test("only the last request carries the JSON Schema as format", async () => {
  const { requests } = await run();
  assert.deepEqual(requests.map((request) => request.body.format !== undefined), [false, false, false, false, true]);
  assert.deepEqual((requests[4]!.body.format as { required: string[] }).required, ["city", "country"]);
});
