import { describe, expect, it } from "vitest";
import { createProviderFromModel, isHandRoutedModelVendor, modelsDevPrefixRoutes } from "../models.js";
import type { AgentSpec, ModelProvider } from "../types.js";
import { BUILTIN_ENDPOINTS } from "./builtin-providers.js";
import { classifyModelsDevProvider, type ModelsDevProvider } from "./models-dev-protocol.js";
import { MODELS_DEV_PROVIDERS } from "./models-dev-providers.js";
import { findModelsDevProvider } from "./models-dev-routes.js";

/**
 * One keyless test per models.dev provider Omega routes, generated from the checked-in snapshot: the
 * provider is built from `<id>:<model>` with a placeholder key, and a recording `fetch` stands in for
 * the vendor. Each test asserts the URL, where the key travels, and the model id on the wire. The
 * expected URL is worked out here from the raw `api` field models.dev publishes, not from the
 * classifier's `baseUrl`, so a classifier bug cannot hide behind its own output.
 */

const RESERVED = new Set(["echo", "vertex"]);
const MODEL = "org/probe-model:v1";
/** Providers models.dev lists with no `api` that Omega's endpoint table knows, and the Omega id that holds the URL. */
const NO_API_WITH_OMEGA_ENDPOINT = ["togetherai", "cerebras", "perplexity", "deepinfra"];
const OMEGA_IDS: Readonly<Record<string, string>> = { togetherai: "together" };

const agent: AgentSpec = { id: "agent_models_dev", name: "Probe", instructions: "Answer.", model: "x", sandbox: { mode: "none" } };

interface Recorded {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

function recorder(): { seen: Recorded[]; fetch: typeof fetch } {
  const seen: Recorded[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => { headers[key] = value; });
    const url = String(input instanceof Request ? input.url : input);
    seen.push({ url, headers, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    const reply = url.endsWith("/v1/messages")
      ? { id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }
      : url.endsWith("/responses")
        ? { id: "r", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] }
        : { id: "c", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
    return Response.json(reply);
  }) as typeof fetch;
  return { seen, fetch: fetchImpl };
}

async function send(provider: ModelProvider): Promise<string> {
  const response = await provider.generate({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] });
  return response.content;
}

/** A value for a `${VARIABLE}` in a base URL: URL-safe and recognisable. */
const urlValue = (name: string) => `v-${name.toLowerCase().replace(/_/g, "-")}`;

/** The URL the first request must go to, from models.dev's own `api` field (or Omega's endpoint table). */
function expectedUrl(provider: ModelsDevProvider): string {
  const omegaId = OMEGA_IDS[provider.id] ?? provider.id;
  const omega = BUILTIN_ENDPOINTS.find((endpoint) => endpoint.id === "api" && endpoint.transport === "chat-completions" && endpoint.providerId === omegaId);
  const root = (provider.api ?? omega?.baseUrl ?? "").replace(/\$\{(\w+)\}/g, (_m, name: string) => urlValue(name)).replace(/\/+$/, "");
  if (provider.npm === "@ai-sdk/anthropic") return `${root}/messages`; // models.dev's Anthropic roots end in /v1
  if (provider.npm === "@ai-sdk/openai") return `${root}/responses`;
  return `${root}/chat/completions`;
}

/** Catalog providers refused although their package is one Omega speaks: Copilot's token exchange, and services that closed or moved. */
const REFUSED_DESPITE_PROTOCOL = new Set(["github-copilot", "clarifai", "crof", "iflowcn", "inference", "lilac", "llmtech"]);

const routable = MODELS_DEV_PROVIDERS.filter((provider) =>
  !isHandRoutedModelVendor(provider.id) && !RESERVED.has(provider.id) && !REFUSED_DESPITE_PROTOCOL.has(provider.id) &&
  provider.protocol !== "other" && provider.protocol !== "google" &&
  (provider.api !== undefined || NO_API_WITH_OMEGA_ENDPOINT.includes(provider.id)));

describe("models.dev catalog routes", () => {
  it("the snapshot holds the whole catalog, sorted, with unique ids", () => {
    expect(MODELS_DEV_PROVIDERS.length).toBeGreaterThan(200);
    const ids = MODELS_DEV_PROVIDERS.map((provider) => provider.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(ids);
    expect(routable.length).toBe(193);
  });

  it("pins which catalog ids are refused and how many route, independently of the classifier", () => {
    // Written out by hand from the 2026-10-02 snapshot: a provider the classifier wrongly reads as `other`
    // (or a route that silently starts working) changes this list, and a snapshot refresh must update it.
    const routes = modelsDevPrefixRoutes();
    expect(routes.filter((entry) => entry.route === "none").map((entry) => entry.id)).toEqual([
      "aihubmix", "amazon-bedrock", "azure-cognitive-services", "clarifai", "cloudflare-ai-gateway", "cohere", "crof",
      "github-copilot", "gitlab", "google-vertex", "google-vertex-anthropic", "iflowcn", "inference", "lilac", "llmtech", "merge-gateway", "qvac", "salad-cloud",
      "sap-ai-core", "v0", "venice", "vercel", "watsonx"
    ]);
    expect(routes.filter((entry) => entry.route === "models.dev").map((entry) => entry.id)).toEqual(routable.map((provider) => provider.id));
    expect(routes.filter((entry) => entry.route === "reserved").map((entry) => entry.id)).toEqual(["echo"]);
    expect(routes).toHaveLength(MODELS_DEV_PROVIDERS.length);
  });

  it.each(routable.map((provider) => [provider.id, provider] as const))("%s:<model> reaches its own endpoint with its own key", async (id, provider) => {
    const keyVar = provider.keyEnv[0]!;
    const env: Record<string, string> = { [keyVar]: `probe-${keyVar}` };
    for (const name of provider.urlEnv) env[name] = urlValue(name);
    const { seen, fetch } = recorder();
    const built = createProviderFromModel(`${id}:${MODEL}`, { env, fetch });

    expect(built.id).toBe(`${id}:${MODEL}`);
    expect(await send(built)).toBe("ok");
    expect(seen).toHaveLength(1);
    const [request] = seen;
    expect(request!.url).toBe(expectedUrl(provider));
    expect(request!.url).not.toContain("probe-");
    expect(request!.body.model).toBe(MODEL);
    if (provider.protocol === "anthropic") {
      expect(request!.headers["x-api-key"]).toBe(`probe-${keyVar}`);
      expect(request!.headers.authorization).toBeUndefined();
    } else {
      expect(request!.headers.authorization).toBe(`Bearer probe-${keyVar}`);
      expect(request!.headers["x-api-key"]).toBeUndefined();
    }
  });
});

describe("models.dev routes: precedence, refusals and variables", () => {
  const firstUrl = async (spec: string, env: Record<string, string>) => {
    const { seen, fetch } = recorder();
    await send(createProviderFromModel(spec, { env, fetch }));
    return seen[0]!;
  };

  it("hand-written routes win: deepseek keeps /v1, openai keeps the Responses API", async () => {
    expect((await firstUrl("deepseek:deepseek-chat", { DEEPSEEK_API_KEY: "k" })).url).toBe("https://api.deepseek.com/v1/chat/completions");
    expect((await firstUrl("openai:gpt-4o-mini", { OPENAI_API_KEY: "k" })).url).toBe("https://api.openai.com/v1/responses");
  });

  it("an Anthropic-protocol vendor goes to <root>/v1/messages with x-api-key", async () => {
    const request = await firstUrl("minimax:MiniMax-M2", { MINIMAX_API_KEY: "mm-key" });
    expect(request.url).toBe("https://api.minimax.io/anthropic/v1/messages");
    expect(request.headers["x-api-key"]).toBe("mm-key");
  });

  it("an @ai-sdk/openai vendor other than OpenAI uses the Responses API", async () => {
    expect((await firstUrl("perplexity-agent:sonar", { PERPLEXITY_API_KEY: "k" })).url).toBe("https://api.perplexity.ai/v1/responses");
  });

  it("a base URL with a ${VARIABLE} needs it set, and uses its value", async () => {
    expect(() => createProviderFromModel("cloudflare-workers-ai:@cf/meta/llama", { env: { CLOUDFLARE_API_KEY: "k" } }))
      .toThrow("Model vendor 'cloudflare-workers-ai' in 'cloudflare-workers-ai:@cf/meta/llama' needs CLOUDFLARE_ACCOUNT_ID set: its base URL is https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1.");
    const request = await firstUrl("cloudflare-workers-ai:@cf/meta/llama", { CLOUDFLARE_ACCOUNT_ID: "acct42", CLOUDFLARE_API_KEY: "cf-key" });
    expect(request.url).toBe("https://api.cloudflare.com/client/v4/accounts/acct42/ai/v1/chat/completions");
    expect(request.headers.authorization).toBe("Bearer cf-key");
  });

  it("a host placeholder after https:// accepts the host written as a URL, with or without a trailing slash", async () => {
    for (const host of ["adb-123.azuredatabricks.net", "https://adb-123.azuredatabricks.net", "https://adb-123.azuredatabricks.net/", "HTTP://adb-123.azuredatabricks.net//"]) {
      const request = await firstUrl("databricks:databricks-claude-sonnet-4-5", { DATABRICKS_HOST: host, DATABRICKS_TOKEN: "t" });
      expect(request.url, host).toBe("https://adb-123.azuredatabricks.net/ai-gateway/mlflow/v1/chat/completions");
    }
  });

  it("the key is models.dev's variable first, then the one Omega's CLI uses for the same id", async () => {
    expect((await firstUrl("zai:glm-4.6", { ZAI_API_KEY: "cli-key" })).headers.authorization).toBe("Bearer cli-key");
    expect((await firstUrl("zai:glm-4.6", { ZAI_API_KEY: "cli-key", ZHIPU_API_KEY: "zhipu-key" })).headers.authorization).toBe("Bearer zhipu-key");
  });

  it("apiKey wins over the environment; no key sends no auth header (a local server)", async () => {
    const { seen, fetch } = recorder();
    await send(createProviderFromModel("alibaba:qwen-max", { apiKey: "explicit", env: { DASHSCOPE_API_KEY: "env" }, fetch }));
    expect(seen[0]!.headers.authorization).toBe("Bearer explicit");
    const local = await firstUrl("lmstudio:qwen2.5", {});
    expect(local.url).toBe("http://127.0.0.1:1234/v1/chat/completions");
    expect(local.headers.authorization).toBeUndefined();
  });

  it("with no key, an Anthropic Messages route sends nothing and names the variable to set", async () => {
    await expect(firstUrl("minimax:MiniMax-M2", {})).rejects.toThrow("No API key for minimax. Set MINIMAX_API_KEY and run again.");
  });

  it("a vendor models.dev lists with no base URL gets Omega's endpoint for it", async () => {
    expect((await firstUrl("togetherai:meta-llama/Llama-3.3-70B-Instruct-Turbo", { TOGETHER_API_KEY: "k" })).url).toBe("https://api.together.xyz/v1/chat/completions");
  });

  it("reserved and unknown prefixes keep the Unknown model vendor error", () => {
    // This file imports models.js alone, so no native-protocol route is registered here.
    const known = "Known: openai, anthropic, azure, google/gemini, groq, openrouter, xai/grok, deepseek, mistral, bedrock — or pass an explicit provider.";
    expect(() => createProviderFromModel("echo:x")).toThrow(`Unknown model vendor 'echo' in 'echo:x'. ${known}`);
    expect(() => createProviderFromModel("nonesuch:llama3.2")).toThrow(`Unknown model vendor 'nonesuch' in 'nonesuch:llama3.2'. ${known}`);
  });

  it("vertex: is reserved even when the catalog has a vertex id", () => {
    // The 2026-10-02 catalog has no `vertex` id, so only a catalog that does can show the reservation working.
    const vertex = classifyModelsDevProvider({ id: "vertex", name: "Vertex", npm: "@ai-sdk/openai-compatible", api: "https://vertex.example/v1", env: ["VERTEX_KEY"] });
    const other = classifyModelsDevProvider({ id: "acme", name: "Acme", npm: "@ai-sdk/openai-compatible", api: "https://acme.example/v1", env: ["ACME_KEY"] });
    const catalog = [other, vertex];
    expect(findModelsDevProvider("vertex", catalog)).toBeUndefined();
    expect(findModelsDevProvider("VERTEX", catalog)).toBeUndefined();
    expect(findModelsDevProvider("acme", catalog)).toBe(other);
    expect(findModelsDevProvider("acme")).toBeUndefined();
    expect(modelsDevPrefixRoutes(catalog)).toEqual([
      { id: "acme", route: "models.dev" },
      { id: "vertex", route: "omega" }
    ]);
  });

  it("a catalog vendor with no route is refused with the reason", () => {
    expect(() => createProviderFromModel("azure-cognitive-services:gpt-4o", { env: {} })).toThrow(
      "Model vendor 'azure-cognitive-services' (Azure Cognitive Services) in 'azure-cognitive-services:gpt-4o' has no route in Omega: speaks the protocol of @ai-sdk/azure, which Omega has no provider for. Pass an explicit provider."
    );
    expect(() => createProviderFromModel("v0:x", { env: {} })).toThrow(/has no route in Omega: models.dev lists no base URL/);
  });

  it.each(["clarifai", "crof", "iflowcn", "lilac", "llmtech"])("%s: is refused because the service has closed, and no key is sent", (vendor) => {
    const { seen, fetch } = recorder();
    const name = findModelsDevProvider(vendor)!.name;
    expect(() => createProviderFromModel(`${vendor}:example`, { apiKey: "test-key", env: {}, fetch })).toThrow(
      `Model vendor '${vendor}' (${name}) in '${vendor}:example' has no route in Omega: the service has closed. Name a model of another vendor.`
    );
    expect(seen).toHaveLength(0);
  });

  it("inference: is refused with the address the service moved to", () => {
    expect(() => createProviderFromModel("inference:example", { env: { INFERENCE_API_KEY: "test-key" } })).toThrow(
      "Model vendor 'inference' (Inference) in 'inference:example' has no route in Omega: its API moved to https://api.inference.net/v1. Pass an explicit provider."
    );
  });

  it("a closed or moved name still goes to the gateway when only the gateway key is set, as before", () => {
    const env = { AGENTCC_API_KEY: ["sk", "agentcc", "0".repeat(32)].join("-"), AGENTCC_BASE_URL: "https://gateway.example.invalid/v1" };
    for (const vendor of ["inference", "lilac"]) {
      expect(createProviderFromModel(`${vendor}:example`, { env })).toMatchObject({ billingSource: "managed" });
    }
  });

  it("opencode-go: keeps its route, whose old address still answers", () => {
    expect(createProviderFromModel("opencode-go:example", { env: { OPENCODE_API_KEY: "test-key" } }).id).toBe("opencode-go:example");
  });

  it("github-copilot is refused although it lists Chat Completions: GITHUB_TOKEN is never sent to it", async () => {
    const { seen, fetch } = recorder();
    expect(() => createProviderFromModel("github-copilot:gpt-4o", { env: { GITHUB_TOKEN: "ghp-probe" }, fetch })).toThrow(
      "Model vendor 'github-copilot' (GitHub Copilot) in 'github-copilot:gpt-4o' has no route in Omega: " +
        "its API takes a Copilot session token, exchanged from a GitHub token, and editor headers, not GITHUB_TOKEN itself. Pass an explicit provider."
    );
    expect(seen).toHaveLength(0);
  });
});
