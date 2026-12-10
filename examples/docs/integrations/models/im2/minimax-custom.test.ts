import assert from "node:assert/strict";
import { test } from "node:test";
import { customizedMiniMax } from "./minimax-custom.ts";

test("customized MiniMax retains Messages URL, api-key auth and body with extra headers", async () => {
  const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return Response.json({ id: "fixture-message", type: "message", role: "assistant", content: [{ type: "text", text: "42" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } });
  };
  let resolutions = 0;
  const provider = customizedMiniMax(async () => { resolutions += 1; return "placeholder-key"; }, fakeFetch);
  const result = await provider.generate({
    agent: { id: "adder", name: "Adder", instructions: "Add.", model: provider.id },
    messages: [{ role: "user", content: "27 + 15?" }], tools: [], modalities: ["text"]
  });
  assert.equal(result.content, "42");
  assert.equal(resolutions, 1);
  assert.equal(calls.length, 1);
  const { url, headers, body } = calls[0]!;
  assert.equal(url, "https://api.minimax.io/anthropic/v1/messages");
  assert.equal(headers.get("x-api-key"), "placeholder-key");
  assert.equal(headers.get("authorization"), null);
  assert.equal(headers.get("x-client-label"), "omega-docs");
  assert.equal(body.model, "MiniMax-M2.7");
  assert.deepEqual(body.messages, [{ role: "user", content: "27 + 15?" }]);
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.thinking, undefined);
  assert.equal(body.response_format, undefined);
  assert.equal(body.output_config, undefined);
});
