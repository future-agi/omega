// An OpenAI-compatible route declares the limits the built-in catalog states for its model.
//
// Before this, ChatCompletionsCompatibleProvider declared no `limits` at all, so a hard spend budget sized every
// call's output allowance, which it also sends as `max_tokens`, at the flat 1,024. On a routed `omega os serve`
// boot that capped the executed verifier's contract call: `openrouter:google/gemini-3.5-flash` spent 842-982 of the
// 1,024 tokens reasoning, the contract came back cut off, and every chat failed closed. The native Vertex provider already
// declares the same catalog entry (65,536). These rows use only names that exist before the fix.
import { describe, expect, it } from "vitest";
import { BUILTIN_MODELS } from "./model-registry/builtin-models.js";
import { ChatCompletionsCompatibleProvider, createProviderFromModel } from "./models.js";

const GEMINI_FLASH_OUTPUT = BUILTIN_MODELS.find((model) => model.id === "gemini-3.5-flash" && model.providerId === "google")
  ?.limits.outputTokens?.value;

const noNetwork = (async () => {
  throw new Error("no request is sent in these rows");
}) as unknown as typeof fetch;

describe("ChatCompletionsCompatibleProvider declares the catalog's limits for its route", () => {
  it("the catalog row these rows read is the 65,536 the Vertex provider declares", () => {
    expect(GEMINI_FLASH_OUTPUT).toBe(65_536);
  });

  it("createProviderFromModel('openrouter:google/gemini-3.5-flash') declares Google's gemini-3.5-flash limits", () => {
    const provider = createProviderFromModel("openrouter:google/gemini-3.5-flash", { apiKey: "k", env: {}, fetch: noNetwork });
    expect(provider.limits?.outputTokens?.value).toBe(65_536);
    expect(provider.limits?.contextTokens?.value).toBe(1_048_576);
  });

  it("createProviderFromModel('google:gemini-3.5-flash') declares the registry route's limits", () => {
    const provider = createProviderFromModel("google:gemini-3.5-flash", { apiKey: "k", env: {}, fetch: noNetwork });
    expect(provider.limits?.outputTokens?.value).toBe(65_536);
  });

  it("a directly constructed provider for google/gemini-3.5-flash declares the same, as Connect builds it", () => {
    const provider = new ChatCompletionsCompatibleProvider({
      id: "google/gemini-3.5-flash",
      model: "google/gemini-3.5-flash",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: "k",
      fetch: noNetwork
    });
    expect(provider.limits?.outputTokens?.value).toBe(65_536);
  });

  it("an explicit limits option wins over the catalog", () => {
    const limits = { outputTokens: { value: 4_096, source: "user" as const } };
    const provider = new ChatCompletionsCompatibleProvider({
      id: "narrow",
      model: "google/gemini-3.5-flash",
      baseUrl: "https://proxy.invalid/v1",
      limits,
      fetch: noNetwork
    });
    expect(provider.limits).toBe(limits);
  });

  it("an unknown model declares nothing, never a guess", () => {
    for (const model of ["acme/unknown-model-1", "gemini-3.5-flash-unknown", "google/", "/gemini-3.5-flash", "local-llama"]) {
      const provider = new ChatCompletionsCompatibleProvider({ id: model, model, baseUrl: "https://proxy.invalid/v1", fetch: noNetwork });
      expect(provider.limits, model).toBeUndefined();
    }
    expect(createProviderFromModel("openrouter:acme/unknown-model-1", { apiKey: "k", env: {}, fetch: noNetwork }).limits).toBeUndefined();
  });

  it("a vendor prefix matches only that vendor's own entry", () => {
    // gemini-3.5-flash is Google's; under another vendor's prefix it is some other model, so nothing is declared.
    const provider = new ChatCompletionsCompatibleProvider({
      id: "x",
      model: "openai/gemini-3.5-flash",
      baseUrl: "https://proxy.invalid/v1",
      fetch: noNetwork
    });
    expect(provider.limits).toBeUndefined();
  });
});
