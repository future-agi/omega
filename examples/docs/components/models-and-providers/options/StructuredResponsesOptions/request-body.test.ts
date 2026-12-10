// Each option appears in the Responses request body under OpenAI's own field name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { structuredResponsesModel } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { modelRequest } from "../../model-request.ts";
import { main } from "./request-body.ts";

test("store, metadata, reasoning, verbosity and the output cap are sent", async () => {
  const expected = {
    model: "your-reasoning-model",
    store: false,
    metadata: { team: "support" },
    reasoning: { effort: "low", summary: "auto" },
    text: { verbosity: "low" },
    max_output_tokens: 2048
  };
  const { result } = await withReplay({ exchanges: [replyExchange(MODELS.openai, { text: "Lisbon." }, { body: expected })] }, main);
  assert.equal(result.content, "Lisbon.");
});

test("parallelToolCalls is sent only on a request that offers tools; nothing is sent when unset", async () => {
  const tool = { name: "get_weather", description: "Forecast.", inputSchema: { type: "object", properties: {} } };
  const exchange = replyExchange(MODELS.openai, { text: "ok" });
  const { requests } = await withReplay({ exchanges: [exchange, exchange, exchange] }, async () => {
    const serial = structuredResponsesModel({ baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", parallelToolCalls: false });
    await serial.generate(modelRequest("hi", { tools: [tool] }));
    await serial.generate(modelRequest("hi"));
    const plain = structuredResponsesModel({ baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" });
    assert.equal(plain.id, "structured-responses");
    await plain.generate(modelRequest("hi", { tools: [tool] }));
  });
  assert.equal(requests[0]!.body.parallel_tool_calls, false);
  assert.equal("parallel_tool_calls" in requests[1]!.body, false);
  for (const field of ["parallel_tool_calls", "store", "metadata", "reasoning", "text", "max_output_tokens"]) {
    assert.equal(field in requests[2]!.body, false, `${field} is absent by default`);
  }
});

test("a request's own maxOutputTokens and the option: the smaller cap is sent", async () => {
  const exchange = replyExchange(MODELS.openai, { text: "ok" });
  const { requests } = await withReplay({ exchanges: [exchange, exchange] }, async () => {
    const capped = structuredResponsesModel({ baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", maxOutputTokens: 2048 });
    await capped.generate(modelRequest("hi", { maxOutputTokens: 256 }));
    await capped.generate(modelRequest("hi", { maxOutputTokens: 4096 }));
  });
  assert.deepEqual(requests.map((r) => r.body.max_output_tokens), [256, 2048]);
});
