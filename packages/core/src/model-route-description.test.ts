import { describe, expect, it } from "vitest";
import { describeModelRoute, type ModelRouteDescription } from "./model-route-description.js";
import { MODELS_DEV_PROVIDERS, findModelsDevProvider, modelsDevRoute } from "./model-registry/index.js";
import handRoutedModelVendorRoute, { createProviderFromModel, modelsDevPrefixRoutes } from "./models.js";
import { NATIVE_PROTOCOL_VENDOR_INFO } from "./native-protocol-routes.js";
import type { ModelRequest } from "./types.js";

/**
 * describeModelRoute and createProviderFromModel branch on the same spec separately. This file turns
 * "the two must agree" into a tested fact: for every route it builds the real provider with a
 * recording fetch, makes one call, and compares the URL the provider posted to with `requestUrl`.
 */

const REQUEST: ModelRequest = {
  agent: { id: "a", name: "a", instructions: "", model: "m" },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"]
};

/** A fetch that records each URL and answers 418, so the call fails without the network. */
function recordingFetch() {
  const urls: string[] = [];
  const fetch = (async (input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return new Response("refused by the test", { status: 418 });
  }) as typeof globalThis.fetch;
  return { urls, fetch };
}

/** One placeholder value for every variable a route needs, so the factory builds it. */
function dummyEnv(route: ModelRouteDescription, extra: Record<string, string> = {}): Record<string, string> {
  return { ...Object.fromEntries(route.requiredEnv.flat().map((name) => [name, `dummy-${name.toLowerCase()}`])), ...extra };
}

/** The URL the provider createProviderFromModel builds for `spec` posts its first call to. */
async function postedUrl(spec: string, env: Record<string, string>): Promise<string | undefined> {
  const { urls, fetch } = recordingFetch();
  const provider = createProviderFromModel(spec, { env, fetch });
  await expect(provider.generate(REQUEST)).rejects.toThrow();
  return urls[0];
}

const HAND_ROUTED = ["openai", "google", "gemini", "groq", "openrouter", "xai", "grok", "deepseek", "mistral"];

describe("describeModelRoute: the hand-written routes", () => {
  it("names the wire, the URL and the key variable of every MODEL_VENDOR_ROUTES prefix, and the provider posts there", async () => {
    for (const vendor of HAND_ROUTED) {
      const spec = `${vendor}:some-model`;
      const route = describeModelRoute(spec, { env: {} });
      const table = handRoutedModelVendorRoute(vendor);
      expect(table, vendor).toBeDefined();
      expect(route).toMatchObject({ vendor, model: "some-model", source: "omega", requiredEnv: [[table!.apiKeyEnv, ...(table!.apiKeyEnvAliases ?? [])]] });
      expect(route.wire).toBe(table!.kind === "openai-responses" ? "responses" : "chat-completions");
      expect(await postedUrl(spec, dummyEnv(route)), spec).toBe(route.requestUrl);
    }
  });

  it("reads the table through handRoutedModelVendorRoute, case-insensitively and own keys only", () => {
    expect(handRoutedModelVendorRoute("OpenAI")).toEqual({ baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OPENAI_API_KEY", kind: "openai-responses" });
    expect(handRoutedModelVendorRoute("constructor")).toBeUndefined();
    expect(handRoutedModelVendorRoute("anthropic")).toBeUndefined();
    const copy = handRoutedModelVendorRoute("groq") as { baseUrl: string };
    copy.baseUrl = "https://changed.example";
    expect(handRoutedModelVendorRoute("groq")?.baseUrl).toBe("https://api.groq.com/openai/v1");
  });

  it("describes anthropic: and claude: as Anthropic Messages", async () => {
    for (const vendor of ["anthropic", "claude"]) {
      const route = describeModelRoute(`${vendor}:claude-sonnet-4-6`, { env: {} });
      expect(route).toEqual({
        vendor,
        model: "claude-sonnet-4-6",
        source: "omega",
        wire: "anthropic-messages",
        requestUrl: "https://api.anthropic.com/v1/messages",
        requiredEnv: [["ANTHROPIC_API_KEY"]]
      });
      expect(await postedUrl(`${vendor}:claude-sonnet-4-6`, dummyEnv(route))).toBe(route.requestUrl);
    }
  });

  it("treats a bare model name as OpenAI, as the factory does", () => {
    expect(describeModelRoute("gpt-4o-mini", { env: {} })).toMatchObject({ vendor: "openai", model: "gpt-4o-mini", wire: "responses" });
  });
});

describe("describeModelRoute: azure:", () => {
  it("has no URL until AZURE_OPENAI_ENDPOINT is set, and needs the key and the endpoint", () => {
    expect(describeModelRoute("azure:my-gpt-4o", { env: {} })).toEqual({
      vendor: "azure",
      model: "my-gpt-4o",
      source: "omega",
      wire: "chat-completions",
      requiredEnv: [["AZURE_OPENAI_API_KEY"], ["AZURE_OPENAI_ENDPOINT"]]
    });
  });

  it("gives the deployments URL with the default api-version: the URL the docs' Azure replays use", async () => {
    const env = { AZURE_OPENAI_ENDPOINT: "https://my-resource.openai.azure.com", AZURE_OPENAI_API_KEY: "k" };
    const route = describeModelRoute("azure:my-gpt-4o", { env });
    expect(route.requestUrl).toBe("https://my-resource.openai.azure.com/openai/deployments/my-gpt-4o/chat/completions?api-version=2024-10-21");
    expect(await postedUrl("azure:my-gpt-4o", env)).toBe(route.requestUrl);
  });

  it("follows AZURE_OPENAI_API_VERSION and a v1 endpoint, as the provider does", async () => {
    const versioned = { AZURE_OPENAI_ENDPOINT: "https://r.openai.azure.com", AZURE_OPENAI_API_VERSION: "2025-01-01-preview", AZURE_OPENAI_API_KEY: "k" };
    expect(describeModelRoute("azure:dep", { env: versioned }).requestUrl).toBe(await postedUrl("azure:dep", versioned));
    const v1 = { AZURE_OPENAI_ENDPOINT: "https://r.services.ai.azure.com/openai/v1", AZURE_OPENAI_API_KEY: "k" };
    const route = describeModelRoute("azure:dep", { env: v1 });
    expect(route.requestUrl).toBe("https://r.services.ai.azure.com/openai/v1/chat/completions");
    expect(await postedUrl("azure:dep", v1)).toBe(route.requestUrl);
  });
});

describe("describeModelRoute: Bedrock and the native-protocol vendors", () => {
  it("describes bedrock: with no wire, no URL and no variables (the AWS credential chain)", () => {
    expect(describeModelRoute("bedrock:us.amazon.nova-pro-v1:0", { env: {} })).toEqual({
      vendor: "bedrock",
      model: "us.amazon.nova-pro-v1:0",
      source: "omega",
      requiredEnv: []
    });
  });

  it("gives each native vendor's required variables, and the factory builds the provider once they are set", () => {
    const serviceKey = JSON.stringify({
      clientid: "sb-client",
      clientsecret: "client-secret",
      url: "https://tenant.authentication.eu10.hana.ondemand.com",
      serviceurls: { AI_API_URL: "https://api.ai.prod.eu-central-1.aws.ml.hana.ondemand.com" }
    });
    for (const info of NATIVE_PROTOCOL_VENDOR_INFO) {
      const spec = `${info.vendor}:some-model`;
      const route = describeModelRoute(spec, { env: {} });
      expect(route).toEqual({ vendor: info.vendor, model: "some-model", source: "native", requiredEnv: info.requiredEnv });
      expect(route.wire).toBeUndefined();
      const env = dummyEnv(route, info.vendor === "sap-ai-core" ? { AICORE_SERVICE_KEY: serviceKey } : {});
      expect(createProviderFromModel(spec, { env }).id).toBe(spec);
    }
  });
});

describe("describeModelRoute: models.dev routes", () => {
  const routed = modelsDevPrefixRoutes().filter((entry) => entry.route === "models.dev").map((entry) => entry.id);

  it("covers every protocol the catalog routes", () => {
    const protocols = new Set(routed.map((id) => findModelsDevProvider(id)!.protocol));
    expect([...protocols].sort()).toEqual(["anthropic", "openai-compatible", "openai-responses"]);
  });

  it("matches the URL every routed catalog provider posts to, base-URL variables filled in", async () => {
    expect(routed.length).toBeGreaterThan(50);
    for (const id of routed) {
      const spec = `${id}:some-model`;
      const keyless = describeModelRoute(spec, { env: {} });
      const route = modelsDevRoute(findModelsDevProvider(id)!);
      if (!route.ok) throw new Error(`${id} has no route`);
      expect(keyless.source, id).toBe("models.dev");
      expect(keyless.requestUrl === undefined, id).toBe(route.urlEnv.length > 0);
      const env = dummyEnv(keyless);
      const described = describeModelRoute(spec, { env });
      expect(described.requestUrl, id).toBeDefined();
      expect(await postedUrl(spec, env), id).toBe(described.requestUrl);
    }
  });

  it("names the key variables first and each base-URL variable as its own group", () => {
    const withUrlEnv = MODELS_DEV_PROVIDERS.find((provider) => provider.urlEnv.length > 0 && modelsDevRoute(provider).ok)!;
    const route = modelsDevRoute(withUrlEnv);
    if (!route.ok) throw new Error("unreachable");
    expect(describeModelRoute(`${withUrlEnv.id}:m`, { env: {} }).requiredEnv).toEqual([route.keyEnv, ...route.urlEnv.map((name) => [name])]);
  });
});

describe("describeModelRoute throws what createProviderFromModel throws", () => {
  const unroutable = MODELS_DEV_PROVIDERS.find((provider) => !modelsDevRoute(provider).ok && !["echo", "vertex"].includes(provider.id));
  const specs = ["openai:", "nonsense:model-1", "constructor:x", "echo:hello", ...(unroutable ? [`${unroutable.id}:m`] : [])];

  for (const spec of specs) {
    it(`for ${spec}`, () => {
      let factoryError: unknown;
      try {
        createProviderFromModel(spec, { env: {} });
      } catch (error) {
        factoryError = error;
      }
      expect(factoryError).toBeInstanceOf(Error);
      expect(() => describeModelRoute(spec, { env: {} })).toThrow((factoryError as Error).message);
    });
  }
});
