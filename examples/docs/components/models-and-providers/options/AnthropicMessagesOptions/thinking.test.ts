// max_tokens and the thinking fields each provider sends. With thinking on, max_tokens is raised to
// leave room for the answer, a temperature is not sent, and a cap at or below the budget is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicMessagesProvider } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { modelRequest } from "../../model-request.ts";
import { main } from "./thinking.ts";

test("maxTokens, thinkingBudget and thinkingEffort on the wire", async () => {
  const reply = replyExchange(MODELS.anthropic, { text: "Rayleigh scattering." });
  const { requests } = await withReplay({ exchanges: [reply, reply, reply] }, main);
  const [short, budget, adaptive] = requests.map((r) => r.body);
  assert.equal(short!.max_tokens, 1024);
  assert.equal("thinking" in short!, false);
  assert.equal(budget!.max_tokens, 4096 + 8192);
  assert.deepEqual(budget!.thinking, { type: "enabled", budget_tokens: 4096 });
  assert.equal(adaptive!.max_tokens, 32000);
  assert.deepEqual(adaptive!.thinking, { type: "adaptive" });
  assert.deepEqual(adaptive!.output_config, { effort: "medium" });
});

test("defaults, temperature, and the refusal of a cap below the thinking budget", async () => {
  const reply = replyExchange(MODELS.anthropic, { text: "ok" });
  const { requests } = await withReplay({ exchanges: [reply, reply, reply] }, async () => {
    const make = (extra: object) => new AnthropicMessagesProvider({ id: "c", model: "claude-sonnet-4-6", authMode: "apiKey", token: () => "k", ...extra });
    await make({}).generate(modelRequest("hi", { temperature: 0.2 }));
    await make({ thinkingBudget: 4096 }).generate(modelRequest("hi", { temperature: 0.2 }));
    await assert.rejects(make({ thinkingBudget: 4096 }).generate(modelRequest("hi", { maxOutputTokens: 1024 })),
      /cannot send max_tokens 1024 with Anthropic thinking\.budget_tokens 4096/);
    await make({ thinkingBudget: 4096 }).generate(modelRequest("hi", { reasoningEffort: "" }));
  });
  assert.equal(requests[0]!.body.max_tokens, 4096, "the default cap");
  assert.equal(requests[0]!.body.temperature, 0.2);
  assert.equal("temperature" in requests[1]!.body, false, "thinking on: no temperature");
  assert.equal("thinking" in requests[2]!.body, false, 'reasoningEffort: "" turns the budget off for that request');
});
