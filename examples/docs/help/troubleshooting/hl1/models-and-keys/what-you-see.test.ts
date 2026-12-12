// The SDK entries on the models-and-keys page: what each model string does before any request is
// sent, and what a missing key does after one is.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatCompletionsModel, runAgent } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { markTestFetch, withReplay } from "@omega/core/testing";
import { replyExchange } from "../../../../_shared/wire-builders.ts";
import { main as agent } from "./agent.ts";
import { main, rejectionOf } from "./what-you-see.ts";

const KNOWN = "Known: openai, anthropic, azure, google/gemini, groq, openrouter, xai/grok, deepseek, mistral, bedrock, cohere, ollama, sap-ai-core, vertex, vertex-anthropic, watsonx — or pass an explicit provider.";

test("an unknown prefix fails when the run starts, naming the prefix and the known ones", async () => {
  assert.equal(await rejectionOf("typo"), `Unknown model vendor 'olama' in 'olama:llama3.2'. ${KNOWN}`);
  // The page shows the model as `<model>`: the docs may only show model ids from models.ts.
  assert.equal(await main("typo"), `Unknown model vendor 'olama' in 'olama:<model>'. ${KNOWN}`);
});

test("vertex: is a prefix: with no credential variable set it says which to set", async () => {
  assert.equal(await main("vertex"), "Vertex credentials are required; set one of OMEGA_VERTEX_CREDS, OMEGA_VERTEX_SA, GOOGLE_APPLICATION_CREDENTIALS.");
});

test("a model name with no prefix builds no provider, so the contract check blocks the run", async () => {
  assert.equal(await main("bare-model"), "Agent contract blocked:\n$.model: No provider is registered for model 'gpt-4o-mini'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.");
  assert.equal(await main("empty-model"), "Invalid model spec 'openai:'. Use 'vendor:model' (e.g. 'openai:gpt-4o-mini').");
});

test("with providers passed, the agent's model must be one provider's id, or the same check blocks the run", async () => {
  const local = chatCompletionsModel({ id: "local", baseUrl: "http://127.0.0.1:9/v1", model: "qwen2.5:7b-instruct" });
  await assert.rejects(
    runAgent({ name: "Helper", instructions: "Answer.", model: "qwen2.5:7b-instruct" }, "Hi", { providers: [local] }),
    { message: "Agent contract blocked:\n$.model: No provider is registered for model 'qwen2.5:7b-instruct'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given." }
  );
});

test("with the prefix, the same agent reaches the vendor", async () => {
  const answer = "Lisbon is the capital of Portugal.";
  const { result, requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { text: answer }, { model: "gpt-4o-mini" })] },
    () => agent("openai:gpt-4o-mini")
  );
  assert.equal(result, answer);
  assert.equal(requests.length, 1);
});

test("under a replay a missing key sends no Authorization header, and the run fails with the plain no-key message", async () => {
  const message = await main("missing-key");
  assert.equal(message, "No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#no-api-key.");
  const seen: Record<string, string>[] = [];
  await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { text: "ok" })] },
    async () => {
      const original = globalThis.fetch;
      globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key] = value;
        });
        seen.push(headers);
        return original(input, init);
      }) as typeof fetch);
      try {
        return await agent();
      } finally {
        globalThis.fetch = original;
      }
    }
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!["authorization"], undefined, "the runner removes OPENAI_API_KEY, so no header goes out");
});

test("a key the vendor refuses names the vendor and its reason, and links to the refused-key section", async () => {
  assert.equal(
    await main("refused-key"),
    "OpenAI refused the key (401: Incorrect API key provided. You can find your API key at https://platform.openai.com/account/api-keys). Set OPENAI_API_KEY to a valid key and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#the-model-provider-refused-the-key-401-or-403."
  );
});
