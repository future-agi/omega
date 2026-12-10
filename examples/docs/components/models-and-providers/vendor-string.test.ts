// Every prefix in the page's table goes to the endpoint the table names, in its wire format, with the
// key read from the variable the table names. providerFromModel replaces how the string becomes a
// provider, and is used only when no `providers` are given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, echoModel, runAgent } from "@omega/core";
import { MODEL_KEY_ENV, MODELS, type ModelVendor } from "../../_shared/models.ts";
import { markTestFetch, replyExchange, withReplay } from "@omega/core/testing";
import { modelRequest } from "./model-request.ts";
import { main } from "./vendor-string.ts";

test("providerFromModel builds the groq: provider with the key from the secret store", async (t) => {
  const before = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  t.after(() => { if (before !== undefined) process.env.GROQ_API_KEY = before; });

  const asked: string[] = [];
  const sent: string[] = [];
  const { result, requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.groq, { text: "Lisbon." })] },
    () => {
      const replayFetch = globalThis.fetch;
      globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get("authorization") ?? "(none)");
        return replayFetch(input, init);
      }) as typeof fetch);
      return main((name) => { asked.push(name); return "key-from-vault"; }).finally(() => { globalThis.fetch = replayFetch; });
    }
  );
  assert.equal(result.content, "Lisbon.");
  assert.deepEqual(asked, ["groq-api-key"]);
  assert.deepEqual(sent, ["Bearer key-from-vault"], "the key came from providerFromModel, not GROQ_API_KEY");
  assert.equal(requests[0]!.url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(requests[0]!.view.wire, "chat-completions");
  assert.equal(requests[0]!.view.model, "openai/gpt-oss-120b", "the part after the colon is the model name");
});

test("providerFromModel is not called when providers are given", async () => {
  let called = 0;
  const result = await runAgent(
    { name: "Helper", instructions: "Answer.", model: MODELS.groq },
    "hi",
    { providers: [echoModel(MODELS.groq)], providerFromModel: (model) => { called += 1; return createProviderFromModel(model); } }
  );
  assert.equal(called, 0);
  assert.equal(result.content, "Echo: hi");
});

// The rows of the page's prefix table: endpoint, key variable, wire format.
const TABLE: readonly (readonly [ModelVendor, string, string, string])[] = [
  ["openai", "https://api.openai.com/v1/responses", "OPENAI_API_KEY", "responses"],
  ["anthropic", "https://api.anthropic.com/v1/messages", "ANTHROPIC_API_KEY", "anthropic-messages"],
  ["claude", "https://api.anthropic.com/v1/messages", "ANTHROPIC_API_KEY", "anthropic-messages"],
  ["google", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "GEMINI_API_KEY", "chat-completions"],
  ["gemini", "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", "GEMINI_API_KEY", "chat-completions"],
  ["groq", "https://api.groq.com/openai/v1/chat/completions", "GROQ_API_KEY", "chat-completions"],
  ["openrouter", "https://openrouter.ai/api/v1/chat/completions", "OPENROUTER_API_KEY", "chat-completions"],
  ["xai", "https://api.x.ai/v1/chat/completions", "XAI_API_KEY", "chat-completions"],
  ["grok", "https://api.x.ai/v1/chat/completions", "XAI_API_KEY", "chat-completions"],
  ["deepseek", "https://api.deepseek.com/v1/chat/completions", "DEEPSEEK_API_KEY", "chat-completions"],
  ["mistral", "https://api.mistral.ai/v1/chat/completions", "MISTRAL_API_KEY", "chat-completions"]
];

test("each prefix: the table's endpoint, key variable and wire format", async () => {
  const { requests } = await withReplay(
    { exchanges: TABLE.map(([vendor]) => replyExchange(MODELS[vendor], { text: "ok" })) },
    async () => {
      for (const [vendor, , variable] of TABLE) {
        assert.equal(MODEL_KEY_ENV[vendor], variable);
        // Only this vendor's variable is set, so a key on the wire proves the provider read it.
        const provider = createProviderFromModel(MODELS[vendor], { env: { [variable]: "placeholder-key" } });
        assert.equal(provider.id, MODELS[vendor], "the provider's id is the whole string");
        await provider.generate(modelRequest());
      }
    }
  );
  TABLE.forEach(([vendor, url, , wire], index) => {
    const request = requests[index]!;
    assert.equal(request.url, url, vendor);
    assert.equal(request.view.wire, wire, vendor);
    const keyHeader = wire === "anthropic-messages" ? "x-api-key" : "authorization";
    assert.equal(request.headers[keyHeader], "<redacted>", `${vendor} sends the key in ${keyHeader}`);
  });
});

test("an unknown prefix throws when the provider is built", () => {
  assert.throws(() => createProviderFromModel("acme:model-1"), /Unknown model vendor 'acme' in 'acme:model-1'/);
});
