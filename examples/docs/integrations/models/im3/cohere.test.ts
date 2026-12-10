// integrations/models/cohere: the minimal example reaches Cohere's v2 Chat API with the key from
// COHERE_API_KEY, replays the tool turn in Cohere's shape, and the output block shows what was sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel } from "@omega/core";
import { ANSWER, COHERE_TURNS, main as output } from "./cohere-output.ts";
import { main } from "./cohere.ts";
import { jsonBody, jsonResponse, withScriptedFetch } from "./scripted-fetch.ts";

test("the output block prints the endpoint, the headers and the body fields", async () => {
  assert.deepEqual(await output(), [
    "request 1: POST https://api.cohere.com/v2/chat",
    "  accept: text/event-stream",
    "  authorization: Bearer <COHERE_API_KEY>",
    "  content-type: application/json",
    "  body: model \"command-a-03-2025\", tools [get_weather], stream true",
    "request 2: POST https://api.cohere.com/v2/chat",
    "  body: tool_plan \"I will look up the weather in Lisbon.\", tool result {\"city\":\"Lisbon\",\"forecast\":\"sunny, 24 degrees\"}",
    `answer: ${ANSWER}`
  ]);
});

test("the run's usage adds up both calls", async () => {
  const { result } = await withScriptedFetch(COHERE_TURNS, { COHERE_API_KEY: "placeholder" }, main);
  assert.equal(result.content, ANSWER);
  assert.equal(result.usage?.inputTokens, 812 + 870);
  assert.equal(result.usage?.outputTokens, 31 + 14);
});

test("the replayed call keeps its id, and the tool result answers it", async () => {
  const { requests } = await withScriptedFetch(COHERE_TURNS, { COHERE_API_KEY: "placeholder" }, main);
  const messages = jsonBody(requests[1]!).messages as Record<string, unknown>[];
  const assistant = messages.find((message) => message.role === "assistant")!;
  assert.deepEqual(assistant.tool_calls, [
    { id: "get_weather_01", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Lisbon\"}" } }
  ]);
  assert.equal(messages.find((message) => message.role === "tool")!.tool_call_id, "get_weather_01");
});

test("CO_API_KEY is read when COHERE_API_KEY is unset, and no key sends no header", async () => {
  const reply = () => jsonResponse({ message: { content: [{ type: "text", text: "ok" }] } });
  const request = { agent: { id: "a", name: "a", instructions: "", model: "cohere:command-a-03-2025" }, messages: [{ role: "user" as const, content: "hi" }], tools: [], modalities: ["text" as const] };
  const sdkKey = await withScriptedFetch([reply], {}, () =>
    createProviderFromModel("cohere:command-a-03-2025", { env: { CO_API_KEY: "from-co" } }).generate(request));
  assert.equal(sdkKey.requests[0]!.headers.authorization, "Bearer from-co");
  const none = await withScriptedFetch([reply], {}, () => createProviderFromModel("cohere:command-a-03-2025", { env: {} }).generate(request));
  assert.equal(none.requests[0]!.headers.authorization, undefined);
});
