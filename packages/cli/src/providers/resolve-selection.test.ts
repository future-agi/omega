import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  BUILTIN_ENDPOINTS, BUILTIN_MODELS, BUILTIN_PROVIDERS, builtinModelRegistry,
  modelDescriptorsFromCatalog,
  ModelRegistry, type EndpointDescriptor,
  type ModelProvider,
  type ModelRequest
} from "@omega/core";
import { OmegaProviderStore } from "./provider-store.js";
import { resolveModelSelection, routeBilling, withRouteIdentity } from "./resolve-selection.js";
import { RedactedSecret } from "../connect/redacted-secret.js";

/**
 * The end-to-end proof that the three layers actually meet: a user's SELECTION resolves against the
 * REGISTRY, binds a CREDENTIAL, and the resulting request on the wire is shaped by the capabilities
 * the registry resolved.
 *
 * The specific thing asserted is the 2026-07-24 outage: a caller sets a temperature against a model
 * whose catalog entry says `temperature: false`, and the field must not reach the provider.
 */
const KEY = "sk-RESOLVECANARY-4a17c9b2";

/** Two OpenRouter models that differ ONLY in the catalog's `temperature` claim. */
function registryWithCatalog(): ModelRegistry {
  return builtinModelRegistry().withModels(
    modelDescriptorsFromCatalog(
      {
        openrouter: {
          models: {
            "vendor/warm-model": { temperature: true, tool_call: true, limit: { context: 128000 } },
            "vendor/cold-model": { temperature: false, tool_call: true, limit: { context: 128000 } }
          }
        }
      },
      "openrouter",
      "openrouter",
      "2026-07-26"
    )
  );
}

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "a", name: "a", instructions: "", model: "m" },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
    ...overrides
  } as ModelRequest;
}

let dir: string;
let store: OmegaProviderStore;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-resolve-"));
  store = new OmegaProviderStore({ dir, env: {} });
  await store.addAccount({
    providerId: "openrouter",
    label: "test",
    authMethod: "api-key",
    material: { kind: "api-key", secret: new RedactedSecret(KEY, "t") }
  });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function capture(modelId: string, temperature: number): Promise<{
  readonly body: Record<string, unknown>;
  readonly authorization: string | null;
}> {
  let body: Record<string, unknown> = {};
  let authorization: string | null = null;
  const resolution = await resolveModelSelection({
    selection: { ref: { providerId: "openrouter", modelId } },
    registry: registryWithCatalog(),
    store,
    env: {},
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      authorization = new Headers(init?.headers).get("authorization");
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch
  });
  expect(resolution.ok).toBe(true);
  if (!resolution.ok) throw new Error(resolution.message);
  await resolution.provider.generate(request({ temperature }));
  return { body, authorization };
}

describe("selection → registry → credential → wire", () => {
  it("preserves media only when both the transport and resolved route prove support", () => {
    const resolved = builtinModelRegistry().resolveRoute({
      ref: { providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra" }
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const media = ["image"] as const;
    const provider: ModelProvider = {
      id: "responses",
      supports: ["text", "image"],
      toolResultMedia: media,
      generate: async () => ({ content: "ok" })
    };

    const identified = withRouteIdentity(provider, resolved.route);

    expect(identified.supports).toEqual(["text", "image"]);
    expect(identified.toolResultMedia).toEqual(media);
  });

  it.each(["no", "unknown"] as const)("fails closed when route vision support is %s", async (visionInput) => {
    const resolved = builtinModelRegistry().resolveRoute({
      ref: { providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra" }
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    let physical: ModelRequest | undefined;
    const provider: ModelProvider = {
      id: "broad-transport",
      supports: ["text", "image", "file"],
      toolResultMedia: ["image", "file"],
      generate: async (incoming) => {
        physical = incoming;
        return { content: "ok" };
      }
    };
    const route = {
      ...resolved.route,
      capabilities: {
        ...resolved.route.capabilities,
        visionInput: { ...resolved.route.capabilities.visionInput, value: visionInput }
      }
    };
    const identified = withRouteIdentity(provider, route);

    expect(identified.supports).not.toContain("image");
    expect(identified.toolResultMedia).not.toContain("image");
    await identified.generate(request({
      messages: [{
        role: "tool",
        name: "view_image",
        toolCallId: "image-call",
        content: [{ type: "image", mimeType: "image/png", data: "SECRET_PIXELS" }]
      }],
      tools: [{
        name: "view_image",
        description: "View pixels",
        inputSchema: { type: "object" },
        metadata: { annotations: { resultMedia: ["image"] } }
      }]
    }));
    expect(physical?.tools).toEqual([]);
    expect(physical?.messages[0]?.content).toBe("[image:image/png omitted: unsupported transport]");
    expect(JSON.stringify(physical)).not.toContain("SECRET_PIXELS");

    physical = undefined;
    await expect(identified.generate(request({
      messages: [{
        role: "user",
        content: [{ type: "image", mimeType: "image/png", data: "DIRECT_SECRET_PIXELS" }]
      }]
    }))).rejects.toThrow("does not support required modalities: image");
    expect(physical).toBeUndefined();
  });

  it("sends the temperature when the catalog proves the model accepts it", async () => {
    const { body } = await capture("vendor/warm-model", 0.7);
    expect(body.temperature).toBe(0.7);
    expect(body.model).toBe("vendor/warm-model");
  });

  it("binds the stored credential at egress", async () => {
    const { authorization } = await capture("vendor/warm-model", 0.7);
    expect(authorization).toBe(`Bearer ${KEY}`);
  });

  it("stamps the resolved capabilities onto the returned provider", async () => {
    const resolution = await resolveModelSelection({
      selection: { ref: { providerId: "openrouter", modelId: "vendor/cold-model" } },
      registry: registryWithCatalog(),
      store,
      env: {}
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    // Before this program nothing downstream of construction could ask this question at all.
    expect(resolution.provider.capabilities?.temperature.value).toBe("no");
    expect(resolution.provider.limits?.contextTokens?.value).toBe(128000);
    expect(resolution.provider.route).toEqual({
      providerId: "openrouter",
      endpointId: "api",
      modelId: "vendor/cold-model",
      accountId: (await store.list()).accounts[0]!.id
    });
    // The route identity names an ACCOUNT, never a credential.
    expect(JSON.stringify(resolution.provider.route)).not.toContain(KEY);
  });
});

describe("a user's account choice is honoured, never quietly replaced", () => {
  it("uses the account the selection names", async () => {
    const second = await store.addAccount({
      providerId: "openrouter",
      label: "second",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(`${KEY}-second`, "t2") }
    });
    let authorization: string | null = null;
    const resolution = await resolveModelSelection({
      selection: {
        ref: { providerId: "openrouter", modelId: "vendor/warm-model" },
        accountId: second.id
      },
      registry: registryWithCatalog(),
      store,
      env: {},
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        authorization = new Headers(init?.headers).get("authorization");
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    await resolution.provider.generate(request());
    expect(authorization).toBe(`Bearer ${KEY}-second`);
  });

  it("refuses when the named account is absent instead of falling back to another one", async () => {
    const resolution = await resolveModelSelection({
      selection: {
        ref: { providerId: "openrouter", modelId: "vendor/warm-model" },
        accountId: "acct_not_here"
      },
      registry: registryWithCatalog(),
      store,
      env: {}
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.code).toBe("no_credential");
    expect(resolution.message).not.toContain(KEY);
  });

  it("falls back to the provider env var only when no account exists", async () => {
    const emptyStore = new OmegaProviderStore({ dir: path.join(dir, "empty"), env: {} });
    let authorization: string | null = null;
    const resolution = await resolveModelSelection({
      selection: { ref: { providerId: "groq", modelId: "openai/gpt-oss-20b" } },
      store: emptyStore,
      env: { GROQ_API_KEY: `${KEY}-env` },
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        authorization = new Headers(init?.headers).get("authorization");
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.credentialSource).toBe("env");
    await resolution.provider.generate(request());
    expect(authorization).toBe(`Bearer ${KEY}-env`);
  });
});

describe("the canonical Codex route sends the catalog verbosity like connect/backend.ts", () => {
  async function codexBody(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
    const codexStore = new OmegaProviderStore({ dir: path.join(dir, "codex-verbosity"), env: {} });
    await codexStore.addAccount({
      providerId: "openai",
      endpointId: "codex",
      label: "chatgpt",
      authMethod: "oauth",
      material: { kind: "oauth", access: new RedactedSecret(`${KEY}-oauth`, "o") }
    });
    let body: Record<string, unknown> = {};
    const resolution = await resolveModelSelection({
      selection: { ref: { providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra" } },
      store: codexStore,
      env,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response("data: {\"type\":\"response.completed\",\"response\":{\"output\":[]}}\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }) as typeof fetch
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return body;
    await resolution.provider.generate(request({ messages: [{ role: "user", content: "hi" }] })).catch(() => undefined);
    return body;
  }

  it("sends text.verbosity from the Codex catalog row, and nothing when the catalog has no row", async () => {
    const codexHome = path.join(dir, "codex-home");
    await mkdir(codexHome, { recursive: true });
    await writeFile(path.join(codexHome, "models_cache.json"), JSON.stringify({
      models: [{ slug: "gpt-5.6-terra", visibility: "list", priority: 1, support_verbosity: true, default_verbosity: "low" }]
    }));
    expect((await codexBody({ CODEX_HOME: codexHome })).text).toEqual({ verbosity: "low" });
    const emptyHome = path.join(dir, "codex-home-empty");
    await mkdir(emptyHome, { recursive: true });
    expect((await codexBody({ CODEX_HOME: emptyHome })).text).toBeUndefined();
  });
});

describe("the Codex route resolves its flags from the registry", () => {
  it("derives request shaping, including original image detail, from the resolved model route", async () => {
    const codexStore = new OmegaProviderStore({ dir: path.join(dir, "codex"), env: {} });
    await codexStore.addAccount({
      providerId: "openai",
      endpointId: "codex",
      label: "chatgpt",
      authMethod: "oauth",
      material: { kind: "oauth", access: new RedactedSecret(`${KEY}-oauth`, "o") }
    });
    let body: Record<string, unknown> = {};
    const resolution = await resolveModelSelection({
      selection: { ref: { providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra" } },
      store: codexStore,
      env: {},
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response("data: {\"type\":\"response.completed\",\"response\":{\"output\":[]}}\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }) as typeof fetch
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    await resolution.provider.generate(request({
      temperature: 0.2,
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "view-call", name: "view_image", arguments: { path: "dense.png" } }]
        },
        {
          role: "tool",
          name: "view_image",
          toolCallId: "view-call",
          content: [{
            type: "image",
            mimeType: "image/png",
            data: "PIXELS",
            imageDetail: "original"
          }]
        }
      ],
      tools: [{ name: "view_image", description: "View image.", inputSchema: { type: "object" } }],
      modalities: ["text", "image"]
    })).catch(() => undefined);
    // The whole point: a caller asked for 0.2 and the route never saw it.
    expect(body.temperature).toBeUndefined();
    // …and the route's other three known refusals are respected on the same request.
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.max_output_tokens).toBeUndefined();
    const input = body.input as Array<{ type?: string; output?: Array<{ detail?: string }> }>;
    const imageOutput = input.find((item) => item.type === "function_call_output")?.output;
    expect(imageOutput?.[0]?.detail).toBe("original");
  });
});

/**
 * SDK-B14 / MZ-09: `omega providers add ollama` stores a keyless (auth=none) account. It must resolve to
 * the local endpoint with no credential on the wire, as the same route does with no account at all.
 */
describe("a stored keyless account binds the local route without a bearer", () => {
  const OLLAMA = { providerId: "ollama", endpointId: "api", modelId: "llama3.3" } as const;

  it("resolves through the account and sends no Authorization header", async () => {
    const account = await store.addAccount({ providerId: "ollama", label: "Ollama (local)", authMethod: "none", material: { kind: "none" } });
    const seen: { url: string; authorization: string | null }[] = [];
    const resolution = await resolveModelSelection({
      selection: { ref: OLLAMA },
      store,
      env: {},
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) throw new Error(resolution.message);
    expect(resolution.credentialSource).toBe("account");
    expect(resolution.account?.id).toBe(account.id);
    expect(resolution.route.transport).toBe("chat-completions");
    await resolution.provider.generate(request());
    expect(seen).toEqual([{ url: "http://localhost:11434/v1/chat/completions", authorization: null }]);
  });

  it("with no stored account the keyless route binds too", async () => {
    const account = await store.addAccount({ providerId: "ollama", label: "Ollama (local)", authMethod: "none", material: { kind: "none" } });
    expect(await store.removeAccount(account.id)).toBe(true);
    const resolution = await resolveModelSelection({ selection: { ref: OLLAMA }, store, env: {} });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.credentialSource).toBe("keyless");
  });

  it("a keyed chat-completions account (groq) still resolves", async () => {
    await store.addAccount({ providerId: "groq", label: "groq", authMethod: "api-key", material: { kind: "api-key", secret: new RedactedSecret(`${KEY}-groq`, "t") } });
    const resolution = await resolveModelSelection({
      selection: { ref: { providerId: "groq", modelId: "openai/gpt-oss-20b" } },
      store,
      env: {}
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.credentialSource).toBe("account");
  });
});

/** SDK-B19: `provider check google/vertex/...` told the user to set GEMINI_API_KEY, an API key Vertex never reads. */
describe("the google/vertex endpoint names its service-account path, not an API key", () => {
  const VERTEX = { providerId: "google", endpointId: "vertex", modelId: "gemini-3.5-flash" } as const;

  it("with no credential at all", async () => {
    const emptyStore = new OmegaProviderStore({ dir: path.join(dir, "empty-vertex"), env: {} });
    const resolution = await resolveModelSelection({ selection: { ref: VERTEX }, store: emptyStore, env: {} });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.code).toBe("no_credential");
    expect(resolution.message).toContain("OMEGA_VERTEX_SA");
    expect(resolution.message).toContain("OMEGA_VERTEX_CREDS");
    expect(resolution.message).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(resolution.message).toContain("omega chat --backend vertex");
    expect(resolution.message).not.toMatch(/set GEMINI_API_KEY/);
    expect(resolution.message).not.toContain("omega providers add google --key-stdin");
  });

  it("with GEMINI_API_KEY set, the transport failure gives the same guidance and no server", async () => {
    const emptyStore = new OmegaProviderStore({ dir: path.join(dir, "empty-vertex-2"), env: {} });
    const resolution = await resolveModelSelection({ selection: { ref: VERTEX }, store: emptyStore, env: { GEMINI_API_KEY: `${KEY}-gemini` } });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.code).toBe("unsupported_transport");
    expect(resolution.message).toContain("GOOGLE_APPLICATION_CREDENTIALS");
    expect(resolution.message).toContain("omega chat --backend vertex");
    expect(resolution.message).not.toMatch(/server/i);
    expect(resolution.message).not.toContain(KEY);
  });
});

/**
 * F-L04-03 (verify L-2): an Anthropic account holding OAuth material is a Claude subscription token, and
 * Omega never sends one. Picking that account explicitly used to build the Messages provider in bearer mode
 * and send the token; it is now refused before any request, with the two routes named.
 */
describe("an Anthropic account with OAuth material is refused, never sent", () => {
  const CLAUDE_TOKEN_FIXTURE = ["sk", "ant", "oat01", "RESOLVESELECTIONFIXTURE"].join("-");

  it("refuses the explicitly selected account before any request, and names the API-key and Claude Code routes", async () => {
    const claudeStore = new OmegaProviderStore({ dir: path.join(dir, "claude-oauth"), env: {} });
    const account = await claudeStore.addAccount({
      providerId: "anthropic",
      label: "legacy claude login",
      authMethod: "oauth",
      material: { kind: "oauth", access: new RedactedSecret(CLAUDE_TOKEN_FIXTURE, "o") }
    });
    let requests = 0;
    const resolution = await resolveModelSelection({
      selection: { ref: { providerId: "anthropic", modelId: "claude-sonnet-4-6" }, accountId: account.id },
      store: claudeStore,
      env: {},
      fetch: (async () => {
        requests += 1;
        return new Response("{}", { status: 200 });
      }) as typeof fetch
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.code).toBe("no_credential");
    expect(resolution.message).toContain("omega login claude");
    expect(resolution.message).toContain("omega code-worker chat --provider claude-code");
    expect(resolution.message).not.toContain(CLAUDE_TOKEN_FIXTURE);
    expect(requests).toBe(0);
  });
});

/**
 * V-M9 pin (lead ruling 261 PORT FOLD, with D1's port): `--model <provider>/<model>` (resolveModelSelection) passes the
 * credential's auth method to withRouteIdentity, so a route bound to an OAuth (subscription) credential is declared
 * plan-billed. After D1 the only built-in OAuth endpoint is the Codex one, which is plan-billed by its endpoint id, so
 * the pin uses a registry with one more OAuth endpoint (openai/plan-fixture, Chat Completions on 127.0.0.1:9, never
 * called: construction only).
 */
const OAUTH_FIXTURE = ["fixture", "vm9", "oauth", "access"].join("-");
const KEY_FIXTURE = ["fixture", "vm9", "api", "key"].join("-");
const PLAN_ENDPOINT: EndpointDescriptor = {
  id: "plan-fixture", providerId: "openai", label: "Fixture OAuth endpoint", transport: "chat-completions",
  baseUrl: "http://127.0.0.1:9/v1", authMethods: ["oauth"], defaultModel: "gpt-4o"
};

describe("V-M9: --model <provider>/<model> declares an OAuth-bound route plan-billed", () => {
  it("an OAuth account on a non-Codex endpoint is plan; an API key on the API endpoint is not", async () => {
    const registry = new ModelRegistry({ providers: BUILTIN_PROVIDERS, endpoints: [...BUILTIN_ENDPOINTS, PLAN_ENDPOINT], models: BUILTIN_MODELS });
    const vm9Store = new OmegaProviderStore({ dir: path.join(dir, "vm9"), env: {} });
    const oauth = await vm9Store.addAccount({ providerId: "openai", label: "fixture subscription", authMethod: "oauth", material: { kind: "oauth", access: new RedactedSecret(OAUTH_FIXTURE, "o") } });
    const planned = await resolveModelSelection({ selection: { ref: { providerId: "openai", endpointId: "plan-fixture", modelId: "gpt-4o" }, accountId: oauth.id }, registry, store: vm9Store, env: {} });
    expect(planned.ok, JSON.stringify(planned)).toBe(true);
    if (!planned.ok) return;
    expect(planned.provider.route).toMatchObject({ providerId: "openai", endpointId: "plan-fixture", modelId: "gpt-4o" });
    expect(routeBilling(planned.provider.route)).toBe("plan");
    const keyed = await vm9Store.addAccount({ providerId: "openai", label: "fixture key", authMethod: "api-key", material: { kind: "api-key", secret: new RedactedSecret(KEY_FIXTURE, "k") } });
    const perToken = await resolveModelSelection({ selection: { ref: { providerId: "openai", modelId: "gpt-4o" }, accountId: keyed.id }, registry, store: vm9Store, env: {} });
    expect(perToken.ok, JSON.stringify(perToken)).toBe(true);
    if (!perToken.ok) return;
    expect(routeBilling(perToken.provider.route)).toBeUndefined();
    expect(JSON.stringify([planned, perToken])).not.toContain(OAUTH_FIXTURE);
  });
});
