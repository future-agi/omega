// integrations/models/cohere, Options: the provider built with createCohereChatProvider sends its
// thinking setting, takes the agent's model by its id, and turns thinking off for reasoningEffort "".
import assert from "node:assert/strict";
import { test } from "node:test";
import { cohereReasoning, main } from "./cohere-provider.ts";
import { jsonBody, sseResponse, withScriptedFetch } from "./scripted-fetch.ts";

const answer = () =>
  sseResponse([
    { type: "content-start", index: 0, delta: { message: { content: { type: "text", text: "" } } } },
    { type: "content-delta", index: 0, delta: { message: { content: { text: "Lisbon." } } } },
    { type: "message-end", delta: { finish_reason: "COMPLETE", usage: { tokens: { input_tokens: 20, output_tokens: 2 } } } }
  ]);

test("the provider sends thinking with its token budget, under the id cohere:<model>", async () => {
  const { result, requests } = await withScriptedFetch([answer], { COHERE_API_KEY: "placeholder" }, main);
  assert.equal(result.content, "Lisbon.");
  assert.equal(cohereReasoning("k").id, "cohere:command-a-reasoning-08-2025");
  const body = jsonBody(requests[0]!);
  assert.equal(body.model, "command-a-reasoning-08-2025");
  assert.deepEqual(body.thinking, { type: "enabled", token_budget: 2048 });
  assert.equal(requests[0]!.headers.authorization, "Bearer placeholder");
});

test("a request with reasoningEffort \"\" is sent thinking disabled", async () => {
  const { requests } = await withScriptedFetch([answer], {}, async () => {
    // Built inside the run: a provider keeps the fetch it was built with.
    const provider = cohereReasoning("k");
    for await (const _event of provider.stream({
      agent: { id: "a", name: "a", instructions: "", model: provider.id },
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      modalities: ["text"],
      reasoningEffort: ""
    })) {
      // drain
    }
  });
  assert.deepEqual(jsonBody(requests[0]!).thinking, { type: "disabled" });
});
