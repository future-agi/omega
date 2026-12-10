// The Google Gemini page: the google: prefix runs the real Chat Completions provider against the
// Gemini API's recorded replies. The tests pin what Gemini receives, and the behaviours the page states.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatCompletionsCompatibleProvider, createProviderFromModel, runAgent, tool } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { withReplay } from "../../../_shared/replay-fetch.ts";
import { replyExchange } from "@omega/core/testing";
import { main as output } from "./google-gemini-output.ts";
import { main } from "./google-gemini.ts";

type Json = Record<string, unknown>;
const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

test("google: the agent runs on the Gemini API's OpenAI-compatible endpoint", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay("google/tool-call", main);
  assert.equal(result.content, "27 + 15 = 42.");
  assert.deepEqual(requests.map((r) => r.url), [GEMINI_URL, GEMINI_URL]);
  const first = requests[0]!.body;
  assert.deepEqual(first.stream_options, { include_usage: true }, "a streamed call asks for usage");
  assert.equal("reasoning_effort" in first, false, "no reasoning_effort unless you set one");
  const assistant = (requests[1]!.body.messages as Json[]).find((message) => message.role === "assistant")!;
  const call = (assistant.tool_calls as Json[])[0]!;
  assert.deepEqual(call.extra_content, { google: { thought_signature: "c2lnbmF0dXJlLTAx" } }, "the captured signature is sent back");
});

test("google: the output script prints what Gemini received", async () => {
  assert.deepEqual(await output(), [
    `request 1: POST ${GEMINI_URL}`,
    "  headers: authorization: Bearer <GEMINI_API_KEY>",
    "  body: model gemini-3.5-flash, stream true",
    "  tools: add",
    "  messages:",
    "    system: Use the add tool.",
    "    user: What is 27 + 15?",
    "  stream_options: {\"include_usage\":true}",
    `request 2: POST ${GEMINI_URL}`,
    "  headers: authorization: Bearer <GEMINI_API_KEY>",
    "  body: model gemini-3.5-flash, stream true",
    "  tools: add",
    "  messages:",
    "    system: Use the add tool.",
    "    user: What is 27 + 15?",
    "    assistant: tool_calls add {\"a\":27,\"b\":15} (thought_signature c2lnbmF0dXJlLTAx)",
    "    tool: {\"sum\":42}",
    "  stream_options: {\"include_usage\":true}",
    "answer: 27 + 15 = 42.",
    "usage: 142 input and 27 output tokens over 2 calls"
  ]);
});

test("google: gemini: builds the same provider class against the same endpoint", () => {
  const env = { GEMINI_API_KEY: "k" };
  assert.ok(createProviderFromModel(MODELS.gemini, { env, retry: false }) instanceof ChatCompletionsCompatibleProvider);
  assert.ok(createProviderFromModel(MODELS.google, { env, retry: false }) instanceof ChatCompletionsCompatibleProvider);
});

test("google: a tool call with no captured signature goes back with none on the google: route", async () => {
  const add = tool({
    name: "add",
    description: "Add two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
  });
  const call = { id: "call_01", name: "add", arguments: { a: 27, b: 15 } };
  const { requests } = await withReplay({
    exchanges: [replyExchange(MODELS.google, { id: "1", toolCalls: [call] }), replyExchange(MODELS.google, { id: "2", text: "42." })]
  }, () => runAgent({ name: "Math", instructions: "Use the add tool.", model: MODELS.google, tools: [add] }, "27 + 15?"));
  const assistant = (requests[1]!.body.messages as Json[]).find((message) => message.role === "assistant")!;
  assert.equal("extra_content" in (assistant.tool_calls as Json[])[0]!, false);
});
