// The smallest example runs the real OpenAI, Anthropic and Chat Completions provider code against
// each vendor's own wire format: same agent, same tool call, three different requests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "@omega/core/testing";
import { ANSWER, VENDORS, exchanges, main as output } from "./switch-providers-output.ts";
import { main } from "./switch-providers.ts";

test("one model string per vendor: each run speaks that vendor's wire format", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const models = VENDORS.map((vendor) => MODELS[vendor]);
  const { result, requests } = await withReplay({ exchanges: models.flatMap(exchanges) }, () => main());

  assert.deepEqual(Object.keys(result), models);
  for (const model of models) assert.equal(result[model], ANSWER);
  assert.deepEqual(requests.map((r) => r.view.wire), [
    "responses", "responses", "anthropic-messages", "anthropic-messages", "chat-completions", "chat-completions"
  ]);
  // The bare model name goes on the wire; the prefix only picks the vendor.
  assert.deepEqual(requests.map((r) => r.view.model), [
    "gpt-4o-mini", "gpt-4o-mini", "claude-sonnet-4-6", "claude-sonnet-4-6", "gemini-3.5-flash", "gemini-3.5-flash"
  ]);
  // The tool result reaches every vendor in its own shape.
  for (const index of [1, 3, 5]) assert.match(requests[index]!.view.toolResults[0]!.output, /sunny, 24 degrees/);
  assert.equal(log.mock.callCount(), 3);
});

test("the output script prints each vendor's endpoint, key header and answer", async () => {
  assert.deepEqual(await output(), [
    "openai:gpt-4o-mini",
    "  wire: responses, key header: authorization",
    "  request 1: POST https://api.openai.com/v1/responses",
    "  request 2: POST https://api.openai.com/v1/responses",
    `  answer: ${ANSWER}`,
    "anthropic:claude-sonnet-4-6",
    "  wire: anthropic-messages, key header: x-api-key",
    "  request 1: POST https://api.anthropic.com/v1/messages",
    "  request 2: POST https://api.anthropic.com/v1/messages",
    `  answer: ${ANSWER}`,
    "google:gemini-3.5-flash",
    "  wire: chat-completions, key header: authorization",
    "  request 1: POST https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    "  request 2: POST https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    `  answer: ${ANSWER}`
  ]);
});
