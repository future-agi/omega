// chatCompletionsModel posts to `<baseUrl>/chat/completions`, sends `model` as given, and sends a
// bearer key only when there is one. The agent reaches it by the provider's id; any other id is
// refused before a request is made.
import assert from "node:assert/strict";
import { test } from "node:test";
import { echoModel, runAgent } from "@omega/core";
import { vendorReply, withReplay } from "@omega/core/testing";
import { main } from "./own-endpoint.ts";

const exchange = {
  request: { url: "https://llm.internal.example/v1/chat/completions", expect: { model: "qwen2.5-7b-instruct" } },
  response: vendorReply("groq:openai/gpt-oss-120b", { text: "Lisbon is the capital of Portugal." })
};

test("the agent names the provider's id; the model name goes on the wire", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: [exchange] }, () => main());
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.equal(requests[0]!.view.wire, "chat-completions");
  assert.equal(requests[0]!.body.stream, true, "the runtime streams when the provider can");
  assert.deepEqual(requests[0]!.body.stream_options, { include_usage: true });
  assert.equal("authorization" in requests[0]!.headers, false, "no key, no Authorization header");
});

test("with MY_ENDPOINT_KEY set, the key goes out as a bearer token", async (t) => {
  t.mock.method(console, "log", () => {});
  process.env.MY_ENDPOINT_KEY = "placeholder-key";
  t.after(() => { delete process.env.MY_ENDPOINT_KEY; });
  const { requests } = await withReplay({ exchanges: [exchange] }, () => main());
  assert.equal(requests[0]!.headers.authorization, "<redacted>");
});

test("an agent whose model matches no registered provider id is blocked before any call", async () => {
  await assert.rejects(
    runAgent({ name: "Helper", instructions: "Hi.", model: "qwen2.5-7b-instruct" }, "hi", { providers: [echoModel("my-endpoint")] }),
    { message: "Agent contract blocked:\n$.model: No provider is registered for model 'qwen2.5-7b-instruct'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given." }
  );
});
