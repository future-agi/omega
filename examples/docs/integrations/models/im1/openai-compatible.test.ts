// The OpenAI-compatible page: chatCompletionsModel against a real HTTP server on 127.0.0.1 that
// speaks Chat Completions. No replay: the provider's requests cross a socket, as they would to a
// local model server.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ChatCompletionsCompatibleProvider, chatCompletionsModel, runAgent } from "@omega/core";
import { startChatServer } from "./local-server.ts";
import { main as output } from "./openai-compatible-output.ts";
import { main } from "./openai-compatible.ts";

test("compatible: the agent runs on a local Chat Completions server with no key", async (t) => {
  t.mock.method(console, "log", () => {});
  const server = await startChatServer([{ text: "Lisbon is the capital of Portugal." }]);
  t.after(() => server.close());
  const result = await main(server.baseUrl);
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request!.path, "/v1/chat/completions");
  assert.equal(request!.headers.authorization, undefined, "no apiKey: no Authorization header");
  assert.equal(request!.body.model, "qwen2.5:0.5b", "the default model: the one the page tells the reader to pull");
  assert.equal(request!.body.stream, true);
  assert.deepEqual(request!.body.stream_options, { include_usage: true });
  assert.deepEqual(result.usage && [result.usage.inputTokens, result.usage.outputTokens], [50, 10], "usage from the last stream chunk");
});

test("compatible: chatCompletionsModel builds a ChatCompletionsCompatibleProvider; apiKey adds a bearer header", async (t) => {
  const server = await startChatServer([{ text: "Lisbon." }]);
  t.after(() => server.close());
  const hosted = chatCompletionsModel({ id: "hosted", baseUrl: server.baseUrl, model: "qwen2.5-7b-instruct", apiKey: "team-key" });
  assert.ok(hosted instanceof ChatCompletionsCompatibleProvider);
  await runAgent({ name: "Helper", instructions: "Answer briefly.", model: hosted.id }, "Capital of Portugal?", { providers: [hosted] });
  assert.equal(server.requests[0]!.headers.authorization, "Bearer team-key");
});

test("compatible: streamOptions null leaves stream_options out for strict servers", async (t) => {
  const server = await startChatServer([{ text: "Lisbon." }]);
  t.after(() => server.close());
  const strict = chatCompletionsModel({ id: "strict", baseUrl: server.baseUrl, model: "qwen2.5-7b-instruct", streamOptions: null });
  await runAgent({ name: "Helper", instructions: "Answer briefly.", model: strict.id }, "Capital of Portugal?", { providers: [strict] });
  assert.equal("stream_options" in server.requests[0]!.body, false);
});

test("compatible: with the server down, the run fails with the connection error", async () => {
  const server = await startChatServer([]);
  const baseUrl = server.baseUrl;
  await server.close();
  await assert.rejects(main(baseUrl), /fetch failed|ECONNREFUSED/);
});

test("compatible: the output script prints what the server received", async () => {
  assert.deepEqual(await output(), [
    "POST /v1/chat/completions",
    "  authorization: (none)",
    "  body: model qwen2.5:0.5b, stream true, stream_options {\"include_usage\":true}",
    "  system: Answer in one sentence.",
    "  user: What is the capital of Portugal?",
    "answer: Lisbon is the capital of Portugal.",
    "usage: 50 input and 10 output tokens"
  ]);
});

test("compatible: the page pulls the model its command passes and the example's default (one model, no 404)", () => {
  const page = readFileSync(new URL("../../../../../docs/public-docs/integrations/models/openai-compatible.md", import.meta.url), "utf8");
  const example = readFileSync(new URL("./openai-compatible.ts", import.meta.url), "utf8");
  const pulled = [...page.slice(page.indexOf("## Set up"), page.indexOf("## Minimal example")).matchAll(/`ollama pull ([^`]+)`/g)].map((m) => m[1]);
  const passed = /^node --import tsx examples\/docs\/integrations\/models\/im1\/openai-compatible\.ts \S+ (\S+)$/m.exec(page)?.[1];
  const byDefault = /model = "([^"]+)"/.exec(example)?.[1];
  assert.deepEqual([...new Set(pulled)], [byDefault], "Set up pulls the example's default model, and only that one");
  assert.equal(passed, byDefault, "the command passes the model Set up pulled");
});
