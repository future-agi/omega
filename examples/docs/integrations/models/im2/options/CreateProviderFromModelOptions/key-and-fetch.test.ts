// Each option's effect on the requests of the five vendor pages' providers: `apiKey` wins over the
// vendor's variable, `fetch` carries every request, `env` replaces process.env as the place the
// variable is read from, and createOmega needs the provider registered.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega, createProviderFromModel, type ModelProvider } from "@omega/core";
import { MODELS } from "../../../../../_shared/models.ts";
import { installReplayFetch, markTestFetch, replyExchange } from "@omega/core/testing";
import { deepseekForTenant, main as deepseek } from "./deepseek.ts";
import { groqForTenant, main as groq } from "./groq.ts";
import { mistralForTenant, main as mistral } from "./mistral.ts";
import { openrouterForTenant, main as openrouter } from "./openrouter.ts";
import { grokForTenant, main as xai } from "./xai.ts";

type Main = (key: string, send: typeof fetch) => Promise<{ readonly content: unknown }>;
type ForTenant = (settings: Record<string, string | undefined>) => ModelProvider;

const CASES: readonly (readonly [string, string, Main, ForTenant])[] = [
  [MODELS.groq, "GROQ_API_KEY", groq, groqForTenant],
  [MODELS.openrouter, "OPENROUTER_API_KEY", openrouter, openrouterForTenant],
  [MODELS.xai, "XAI_API_KEY", xai, grokForTenant],
  [MODELS.deepseek, "DEEPSEEK_API_KEY", deepseek, deepseekForTenant],
  [MODELS.mistral, "MISTRAL_API_KEY", mistral, mistralForTenant]
];

const authorization = (init?: RequestInit) => new Headers(init?.headers).get("authorization") ?? "(none)";

for (const [model, variable, main, forTenant] of CASES) {
  test(`${model}: apiKey beats ${variable}, and every request goes through the given fetch`, async (t) => {
    process.env[variable] = "key-from-environment";
    const replay = installReplayFetch({ exchanges: [replyExchange(model, { text: "Lisbon." })] });
    const replayFetch = globalThis.fetch;
    const viaGlobal: string[] = [];
    const viaProxy: string[] = [];
    globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
      viaGlobal.push(authorization(init));
      return replayFetch(input, init);
    }) as typeof fetch);
    t.after(() => {
      globalThis.fetch = replayFetch;
      replay.restore();
      delete process.env[variable];
    });
    const proxy = (async (input: string | URL | Request, init?: RequestInit) => {
      viaProxy.push(authorization(init));
      return replayFetch(input, init);
    }) as typeof fetch;

    const result = await main("key-from-vault", proxy);
    replay.assertDone();
    assert.equal(result.content, "Lisbon.");
    assert.deepEqual(viaProxy, ["Bearer key-from-vault"]);
    assert.deepEqual(viaGlobal, [], "the global fetch saw no request");
  });

  test(`${model}: env replaces process.env; a map without ${variable} sends no key`, async (t) => {
    process.env[variable] = "key-from-environment";
    const replay = installReplayFetch({
      exchanges: [
        replyExchange(model, { text: "One." }),
        replyExchange(model, { text: "Two." }),
        replyExchange(model, { text: "Three." })
      ]
    });
    const replayFetch = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(authorization(init));
      return replayFetch(input, init);
    }) as typeof fetch);
    t.after(() => {
      globalThis.fetch = replayFetch;
      replay.restore();
      delete process.env[variable];
    });
    const request = {
      agent: agent({ name: "Helper", instructions: "Answer.", model }).spec,
      messages: [{ role: "user" as const, content: "hi" }],
      tools: [],
      modalities: ["text" as const]
    };
    await forTenant({ [variable]: "tenant-key" }).generate(request);
    await forTenant({}).generate(request);
    await createProviderFromModel(model, { apiKey: "" }).generate(request);
    replay.assertDone();
    assert.deepEqual(seen, ["Bearer tenant-key", "(none)", "(none)"], "an empty apiKey sends no key either");
  });

  test(`${model}: createOmega does not build a provider from the model string`, async () => {
    const app = () => createOmega({ agents: [agent({ name: "Helper", instructions: "Answer.", model })] });
    let failure: unknown;
    try {
      await app().run("hi");
    } catch (error) {
      failure = error;
    }
    assert.match(String(failure), new RegExp(`No provider is registered for model '${model.replace(/[/.]/g, "\\$&")}'`));
  });
}
