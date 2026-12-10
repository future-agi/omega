import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import "../native-protocol-routes.js";
import { modelsDevPrefixRoutes } from "../models.js";
import {
  classifyModelsDevApi,
  classifyModelsDevProvider,
  modelsDevProviderSource,
  renderModelsDevProvidersModule
} from "./models-dev-protocol.js";
import { MODELS_DEV_PROVIDERS, MODELS_DEV_PROVIDERS_GENERATED_AT } from "./models-dev-providers.js";
import { renderModelsDevOtherProtocols } from "./models-dev-routes.js";

const sibling = (name: string) => fileURLToPath(new URL(`./${name}`, import.meta.url));

/** A cut of models.dev api.json covering every rule, in the raw shape the generator reads. */
const FIXTURE = {
  "fireworks-ai": { id: "fireworks-ai", name: "Fireworks AI", npm: "@ai-sdk/openai-compatible", api: "https://api.fireworks.ai/inference/v1/", env: ["FIREWORKS_API_KEY"], models: {} },
  minimax: { id: "minimax", name: "MiniMax", npm: "@ai-sdk/anthropic", api: "https://api.minimax.io/anthropic/v1", env: ["MINIMAX_API_KEY"] },
  oddclaude: { id: "oddclaude", name: "Odd", npm: "@ai-sdk/anthropic", api: "https://odd.example/anthropic", env: ["ODD_KEY"] },
  "cloudflare-workers-ai": {
    id: "cloudflare-workers-ai",
    name: "Cloudflare Workers AI",
    npm: "@ai-sdk/openai-compatible",
    api: "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1",
    env: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_KEY"]
  },
  "privatemode-ai": { id: "privatemode-ai", name: "Privatemode AI", npm: "@ai-sdk/openai-compatible", api: "http://localhost:8080/v1", env: ["PRIVATEMODE_API_KEY", "PRIVATEMODE_ENDPOINT"] },
  "perplexity-agent": { id: "perplexity-agent", name: "Perplexity Agent", npm: "@ai-sdk/openai", api: "https://api.perplexity.ai/v1", env: ["PERPLEXITY_API_KEY"] },
  azure: { id: "azure", name: "Azure", npm: "@ai-sdk/azure", env: ["AZURE_RESOURCE_NAME", "AZURE_API_KEY"] },
  deepinfra: { id: "deepinfra", name: "Deep Infra", npm: "@ai-sdk/deepinfra", env: ["DEEPINFRA_API_KEY"] },
  google: { id: "google", name: "Google", npm: "@ai-sdk/google", env: ["GOOGLE_API_KEY", "GEMINI_API_KEY"] },
  bare: { name: "No package" }
};

describe("classifyModelsDevApi", () => {
  const byId = new Map(classifyModelsDevApi(FIXTURE).map((provider) => [provider.id, provider]));

  it("sorts by id and keeps every entry, defaulting a missing package to other", () => {
    expect([...byId.keys()]).toEqual([...Object.keys(FIXTURE)].sort());
    expect(byId.get("bare")).toMatchObject({ npm: "", protocol: "other", env: [], keyEnv: [] });
  });

  it("Chat Completions roots are kept as published, without a trailing slash", () => {
    expect(byId.get("fireworks-ai")).toMatchObject({ protocol: "openai-compatible", baseUrl: "https://api.fireworks.ai/inference/v1", keyEnv: ["FIREWORKS_API_KEY"], urlEnv: [] });
  });

  it("an Anthropic root loses its /v1, which the Messages provider adds back; one without /v1 gets no base URL", () => {
    expect(byId.get("minimax")).toMatchObject({ protocol: "anthropic", baseUrl: "https://api.minimax.io/anthropic" });
    expect(byId.get("oddclaude")?.baseUrl).toBeUndefined();
    expect(byId.get("oddclaude")?.note).toBe("its Anthropic base URL does not end in /v1");
  });

  it("variables in the URL are URL variables; endpoint-style variables are not keys", () => {
    expect(byId.get("cloudflare-workers-ai")).toMatchObject({ urlEnv: ["CLOUDFLARE_ACCOUNT_ID"], keyEnv: ["CLOUDFLARE_API_KEY"] });
    expect(byId.get("privatemode-ai")).toMatchObject({ urlEnv: [], keyEnv: ["PRIVATEMODE_API_KEY"] });
  });

  it("@ai-sdk/openai is the Responses API; unknown packages and missing URLs are explained, never guessed", () => {
    expect(byId.get("perplexity-agent")).toMatchObject({ protocol: "openai-responses", baseUrl: "https://api.perplexity.ai/v1" });
    expect(byId.get("azure")).toMatchObject({ protocol: "other", note: "speaks the protocol of @ai-sdk/azure, which Omega has no provider for", keyEnv: ["AZURE_API_KEY"] });
    expect(byId.get("deepinfra")).toMatchObject({ protocol: "openai-compatible", note: "models.dev lists no base URL" });
    expect(byId.get("deepinfra")?.baseUrl).toBeUndefined();
    expect(byId.get("google")).toMatchObject({ protocol: "google", keyEnv: ["GOOGLE_API_KEY", "GEMINI_API_KEY"] });
  });
});

describe("the checked-in snapshot", () => {
  it("is exactly what the classifier and renderer produce from its own models.dev fields", () => {
    for (const provider of MODELS_DEV_PROVIDERS) {
      expect(classifyModelsDevProvider(modelsDevProviderSource(provider)), provider.id).toEqual(provider);
    }
    const text = readFileSync(sibling("models-dev-providers.ts"), "utf8");
    expect(text).toBe(renderModelsDevProvidersModule(MODELS_DEV_PROVIDERS, MODELS_DEV_PROVIDERS_GENERATED_AT));
  });

  it("the other-protocols list is every provider createProviderFromModel refuses, and nothing else", () => {
    const routes = modelsDevPrefixRoutes();
    const refused = routes.filter((entry) => entry.route === "none");
    const text = readFileSync(sibling("models-dev-other-protocols.json"), "utf8");
    expect(text).toBe(renderModelsDevOtherProtocols(MODELS_DEV_PROVIDERS, refused, MODELS_DEV_PROVIDERS_GENERATED_AT));
    const listed = (JSON.parse(text) as { providers: { id: string; reason: string }[] }).providers;
    expect(listed.map((entry) => entry.id)).toEqual(expect.arrayContaining(["azure-cognitive-services", "amazon-bedrock", "google-vertex", "v0"]));
    expect(listed.every((entry) => entry.reason.length > 0)).toBe(true);
    expect(routes.filter((entry) => entry.route === "omega").map((entry) => entry.id).sort())
      .toEqual(["anthropic", "azure", "cohere", "deepseek", "google", "groq", "mistral", "openai", "openrouter", "sap-ai-core", "watsonx", "xai"]);
    expect(routes.filter((entry) => entry.route === "reserved").map((entry) => entry.id)).toEqual(["echo"]);
  });
});
