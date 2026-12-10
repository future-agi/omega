// integrations/models/ollama: the minimal example reaches a server that speaks Ollama's native
// /api/chat over real HTTP, sends num_ctx with every request, replays the tool turn with tool_name,
// and reads the streamed answer and the token counts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOllamaChatProvider } from "@omega/core";
import { ANSWER, main as check, runChecked } from "./ollama-check.ts";
import { ollamaModel } from "./ollama.ts";
import { startOllamaServer } from "./ollama-server.ts";

test("the agent answers through /api/chat, with the context window on every request", async () => {
  const { result, requests } = await runChecked();
  assert.equal(result.content, ANSWER);
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.path, "/api/chat");
    assert.equal(request.body.stream, true);
    assert.deepEqual(request.body.options, { num_ctx: 32768 });
    assert.equal(request.authorization, undefined);
  }
});

test("the second request replays the call with an object argument and names the tool in the result", async () => {
  const { requests } = await runChecked();
  const messages = requests[1]!.body.messages as Record<string, unknown>[];
  assert.deepEqual(messages.find((message) => message.role === "assistant")!.tool_calls, [
    { function: { name: "get_order_status", arguments: { orderId: "A-1001" } } }
  ]);
  const result = messages.find((message) => message.role === "tool")!;
  assert.equal(result.tool_name, "get_order_status");
  assert.deepEqual(JSON.parse(String(result.content)), { orderId: "A-1001", status: "shipped", eta: "2026-09-26" });
});

test("usage adds up Ollama's prompt_eval_count and eval_count over both calls", async () => {
  const { result } = await runChecked();
  assert.equal(result.usage?.inputTokens, 310 + 352);
  assert.equal(result.usage?.outputTokens, 24 + 17);
});

test("the provider's id is ollama/<model>, and a local server with no key bills as free", () => {
  const provider = ollamaModel();
  assert.equal(provider.id, "ollama/qwen3:8b");
  assert.equal(provider.billing, "free");
});

test("a key is sent as a bearer token, for ollama.com", async () => {
  const server = await startOllamaServer([{ chunks: [{ content: "ok" }], promptEvalCount: 1, evalCount: 1 }]);
  try {
    const provider = createOllamaChatProvider({ baseUrl: server.baseUrl, model: "gpt-oss:120b", apiKey: "placeholder-key" });
    await provider.generate({
      agent: { id: "a", name: "a", instructions: "", model: provider.id },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"]
    });
    assert.equal(server.requests[0]!.authorization, "Bearer placeholder-key");
    assert.equal(server.requests[0]!.body.stream, false);
    assert.equal(provider.billing, "paid");
  } finally {
    await server.close();
  }
});

test("the check prints what the server received", async () => {
  const print = console.log;
  const lines: string[] = [];
  console.log = (line: unknown) => lines.push(String(line));
  try {
    await check();
  } finally {
    console.log = print;
  }
  assert.deepEqual(lines.slice(0, 6), [
    "answer: " + ANSWER,
    "request 1: POST /api/chat",
    "  model qwen3:8b, stream true, options {\"num_ctx\":32768}, authorization none",
    "  tools get_order_status; messages: system, user",
    "request 2: POST /api/chat",
    "  model qwen3:8b, stream true, options {\"num_ctx\":32768}, authorization none"
  ]);
  assert.equal(lines[6], "  tools get_order_status; messages: system, user, assistant, tool (get_order_status)");
});
