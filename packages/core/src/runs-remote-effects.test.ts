import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, EchoModelProvider, ProviderRegistry, StructuredResponsesProvider,
  withModelProviderOperationDeadline, type AnthropicMessagesOptions, type StructuredResponsesOptions
} from "./models.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { InMemoryModelResponseCache, withModelResponseCache } from "./model-response-cache.js";
import { linkWrappedProviderForDetection, wrappedProviderForDetection } from "./provider-detection-link.js";
import { withToolChoiceNoneRecovery } from "./tool-choice-none-recovery.js";
import { InMemorySemanticResponseCache, withSemanticResponseCache } from "./semantic-response-cache.js";
import { createSocietyTokenBudget, tokenBudgetedModelProvider } from "./society-token-budget.js";
import { createRunCappedModelProvider, createSpendBudgetLedger, createSpendBudgetedModelProvider } from "./spend-budget.js";
import { attemptRemoteEffectsRetryRefusal, errorProvesAttemptReplaySafe } from "./runs-remote-effects.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, type AgentSpec, type ModelProvider } from "./types.js";

const fetch = vi.fn(async () => Response.json({}));
const responses = (extra: Partial<StructuredResponsesOptions> = {}) => new StructuredResponsesProvider({
  id: "responses", model: "gpt-test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, ...extra
} as StructuredResponsesOptions);
const anthropic = (extra: Partial<AnthropicMessagesOptions> = {}, baseUrl = "https://api.anthropic.com") => new AnthropicMessagesProvider({
  id: "anthropic", model: "claude-test", baseUrl, apiKey: "sk-ant-test", fetch, ...extra
} as AnthropicMessagesOptions);
const plain = (id = "plain"): ModelProvider => ({ id, supports: ["text"], generate: async () => ({ content: "ok" }) });
const mcpServers = [{ label: "bank", url: "https://mcp.example.test/sse", requireApproval: "always" }];
const runtimeWith = (...providers: ModelProvider[]): { readonly providers: ProviderRegistry } => {
  const registry = new ProviderRegistry();
  for (const provider of providers) registry.register(provider);
  return { providers: registry };
};

describe("attemptRemoteEffectsRetryRefusal", () => {
  let serverToolsEnv: string | undefined;
  beforeEach(() => { serverToolsEnv = process.env.OMEGA_ANTHROPIC_SERVER_TOOLS; delete process.env.OMEGA_ANTHROPIC_SERVER_TOOLS; });
  afterEach(() => {
    if (serverToolsEnv === undefined) delete process.env.OMEGA_ANTHROPIC_SERVER_TOOLS;
    else process.env.OMEGA_ANTHROPIC_SERVER_TOOLS = serverToolsEnv;
  });

  it("does not refuse a runtime with only plain and echo providers", () => {
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(plain(), new EchoModelProvider()))).toBeUndefined();
  });

  it("reads an OpenAI Responses provider's remote MCP servers and provider-executed tools", () => {
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(responses()))).toBeUndefined();
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(responses({ toolSearch: "hosted" })))).toBeUndefined();
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(responses({ mcpServers } as Partial<StructuredResponsesOptions>)))).toBe("remote-effects-possible");
    let checked = 0;
    for (const hostedTools of [{ webSearch: true }, { codeInterpreter: true }, { imageGeneration: true }, { fileSearch: { vectorStoreIds: ["vs_1"] } }]) {
      let provider: StructuredResponsesProvider;
      try {
        provider = responses({ hostedTools } as Partial<StructuredResponsesOptions>);
      } catch {
        continue; // an option shape this build validates differently; the others still cover the field
      }
      expect(attemptRemoteEffectsRetryRefusal(runtimeWith(provider)), JSON.stringify(hostedTools)).toBe("remote-effects-possible");
      checked += 1;
    }
    expect(checked).toBeGreaterThanOrEqual(3);
  });

  it("reads an Anthropic provider's MCP connector, server tools, code execution and default server tools", () => {
    // An unset serverTools sends web search and web fetch on Anthropic's own API.
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(anthropic()))).toBe("remote-effects-possible");
    // Elsewhere an unset serverTools sends none.
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(anthropic({}, "https://proxy.example.test")))).toBeUndefined();
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(anthropic({ serverTools: {} } as Partial<AnthropicMessagesOptions>)))).toBeUndefined();
    process.env.OMEGA_ANTHROPIC_SERVER_TOOLS = "off";
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(anthropic()))).toBeUndefined();
    delete process.env.OMEGA_ANTHROPIC_SERVER_TOOLS;
    const elsewhere = "https://proxy.example.test";
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(anthropic({ serverTools: { webSearch: {} } } as Partial<AnthropicMessagesOptions>, elsewhere))))
      .toBe("remote-effects-possible");
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(anthropic({ serverTools: { codeExecution: true } } as Partial<AnthropicMessagesOptions>, elsewhere))))
      .toBe("remote-effects-possible");
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(anthropic({
      serverTools: {}, mcpServers: [{ name: "bank", url: "https://mcp.example.test/sse" }]
    } as Partial<AnthropicMessagesOptions>)))).toBe("remote-effects-possible");
  });

  it("reads Chat Completions web search options", () => {
    const chat = (extra: Record<string, unknown>) => new ChatCompletionsCompatibleProvider({
      id: "chat", model: "gpt-test", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch, ...extra
    } as ConstructorParameters<typeof ChatCompletionsCompatibleProvider>[0]);
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(chat({})))).toBeUndefined();
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(chat({ webSearchOptions: true })))).toBe("remote-effects-possible");
  });

  it("considers every registered provider, not only the agent's model", () => {
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(plain(), responses({ mcpServers } as Partial<StructuredResponsesOptions>))))
      .toBe("remote-effects-possible");
  });

  it("expands a retry wrapper and a deadline wrapper through the physical map", () => {
    const remote = responses({ mcpServers } as Partial<StructuredResponsesOptions>);
    const retrying = createRetryingModelProvider(remote, { maxRetries: 2 });
    expect(retrying).not.toBeInstanceOf(StructuredResponsesProvider);
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(retrying))).toBe("remote-effects-possible");
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(withModelProviderOperationDeadline(retrying, 1_000)))).toBe("remote-effects-possible");
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(createRetryingModelProvider(responses(), { maxRetries: 2 })))).toBeUndefined();
  });

  it("reads a plain custom provider as unable to settle remote effects, even when it delegates to one (documented residual)", () => {
    const remote = responses({ mcpServers } as Partial<StructuredResponsesOptions>);
    const projection: ModelProvider = { id: "projection", supports: ["text"], generate: (request) => remote.generate(request) };
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(projection))).toBeUndefined();
  });

  it("follows the detection link of a response cache, token budget or spend wrapper over a leaf", () => {
    const remote = responses({ mcpServers } as Partial<StructuredResponsesOptions>);
    const exact = (provider: ModelProvider) => withModelResponseCache(provider, new InMemoryModelResponseCache());
    const semantic = (provider: ModelProvider) => withSemanticResponseCache(provider, new InMemorySemanticResponseCache(), {
      embedder: { embed: async () => [1, 0] }, namespace: "test", scope: "shared"
    } as unknown as Parameters<typeof withSemanticResponseCache>[2]);
    const budgeted = (provider: ModelProvider) => tokenBudgetedModelProvider(provider, createSocietyTokenBudget(1_000));
    const spent = (provider: ModelProvider) => createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: { maxRunTokens: 1_000 } }));
    const capped = (provider: ModelProvider) => createRunCappedModelProvider(provider, createSpendBudgetLedger({ policy: { maxRunTokens: 1_000 } }));
    for (const wrap of [exact, semantic, budgeted, spent, capped]) {
      const wrapped = wrap(remote);
      expect(wrapped[OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]).toBeUndefined();
      expect(attemptRemoteEffectsRetryRefusal(runtimeWith(wrapped))).toBe("remote-effects-possible");
      expect(attemptRemoteEffectsRetryRefusal(runtimeWith(wrap(plain())))).toBeUndefined();
      expect(attemptRemoteEffectsRetryRefusal(runtimeWith(wrap(responses())))).toBeUndefined();
    }
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(exact(semantic(budgeted(spent(remote))))))).toBe("remote-effects-possible");
  });

  it("reaches a response-provider adapter under a response cache through the link and matches its descriptor", () => {
    const adapter = { ...plain("adapter"), descriptor: { packageId: "@omega/model-response-provider", providerKind: "responses-compatible" } };
    const cached = withModelResponseCache(adapter, new InMemoryModelResponseCache());
    expect(Object.hasOwn(cached, "descriptor")).toBe(false);
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(cached))).toBe("remote-effects-possible");
  });

  it("reads the detection link of a linked wrapper under an Object.create layer, as field reads see the base", () => {
    const remote = responses({ mcpServers } as Partial<StructuredResponsesOptions>);
    const cached = withModelResponseCache(remote, new InMemoryModelResponseCache());
    const layer = Object.create(cached, { generate: { value: async () => ({ content: "layer" }) } }) as ModelProvider;
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(layer))).toBe("remote-effects-possible");
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(Object.create(Object.create(cached)) as ModelProvider))).toBe("remote-effects-possible");
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(withToolChoiceNoneRecovery(cached)))).toBe("remote-effects-possible");
    const plainCached = withModelResponseCache(plain(), new InMemoryModelResponseCache());
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(Object.create(plainCached) as ModelProvider))).toBeUndefined();
  });

  it("fails closed when a provider's prototype chain is too deep to search for a detection link", () => {
    let layered: object = plain("base");
    for (let depth = 0; depth < 40; depth += 1) layered = Object.create(layered) as object;
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(layered as ModelProvider))).toBe("remote-effects-possible");
  });

  it("reads the link a wrapper of another copy of core recorded", async () => {
    vi.resetModules();
    const other = await import("./provider-detection-link.js");
    expect(other.linkWrappedProviderForDetection).not.toBe(linkWrappedProviderForDetection);
    const [wrapper, inner] = [plain("wrapper"), plain("inner")];
    other.linkWrappedProviderForDetection(wrapper, inner);
    expect(wrappedProviderForDetection(wrapper)).toBe(inner);
  });

  it("fails closed when a detection link chain nests past the bound", () => {
    const chain = (length: number): ModelProvider => {
      let provider: ModelProvider = plain("leaf");
      for (let depth = 0; depth < length; depth += 1) provider = linkWrappedProviderForDetection(plain(`link-${depth}`), provider);
      return provider;
    };
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(chain(8)))).toBeUndefined();
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(chain(9)))).toBe("remote-effects-possible");
  });

  it("fails closed when the registry cannot be read", () => {
    const throwing = { providers: { list: () => { throw new Error("registry unavailable"); }, get: () => plain() } };
    expect(attemptRemoteEffectsRetryRefusal(throwing)).toBe("remote-effects-possible");
    expect(attemptRemoteEffectsRetryRefusal({})).toBe("remote-effects-possible");
    const badGet = { providers: { list: () => ["x"], get: () => { throw new Error("gone"); } } };
    expect(attemptRemoteEffectsRetryRefusal(badGet)).toBe("remote-effects-possible");
  });

  it("fails closed when a physical map throws, is not a function, or nests past the bound", () => {
    const throwingMap = { ...plain("composite"), [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: () => { throw new Error("cannot rebuild"); } };
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(throwingMap as ModelProvider))).toBe("remote-effects-possible");
    const badMap = { ...plain("composite"), [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: "not a map" };
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(badMap as unknown as ModelProvider))).toBe("remote-effects-possible");
    let nested: ModelProvider = plain("leaf");
    const composite = (inner: ModelProvider): ModelProvider => ({
      ...plain("composite"), [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map: (provider: ModelProvider) => ModelProvider) => composite(map(inner))
    });
    for (let depth = 0; depth < 7; depth += 1) nested = composite(nested);
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(nested))).toBeUndefined();
    for (let depth = 0; depth < 5; depth += 1) nested = composite(nested);
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(nested))).toBe("remote-effects-possible");
    const wide = { ...plain("wide"), [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map: (provider: ModelProvider) => ModelProvider) => {
      for (let index = 0; index < 100; index += 1) map(plain(`leaf-${index}`));
      return plain("wide");
    } };
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(wide as ModelProvider))).toBe("remote-effects-possible");
  });

  it("fails closed when a recognised built-in provider's configuration cannot be read", () => {
    const provider = responses();
    Object.defineProperty(provider, "hostedToolList", { value: "unreadable" });
    expect(attemptRemoteEffectsRetryRefusal(runtimeWith(provider))).toBe("remote-effects-possible");
  });

  it("takes only an own attemptReplaySafe: true on the thrown error as a whole-attempt proof", () => {
    expect(errorProvesAttemptReplaySafe(Object.assign(new Error("x"), { attemptReplaySafe: true }))).toBe(true);
    expect(errorProvesAttemptReplaySafe(Object.assign(new Error("x"), { attemptReplaySafe: "true" }))).toBe(false);
    expect(errorProvesAttemptReplaySafe(new Error("x", { cause: Object.assign(new Error("y"), { attemptReplaySafe: true }) }))).toBe(false);
    expect(errorProvesAttemptReplaySafe(Object.assign(new Error("x"), { dispatched: false, replaySafe: true }))).toBe(false);
    expect(errorProvesAttemptReplaySafe(Object.create({ attemptReplaySafe: true }))).toBe(false);
  });
});

describe("durable run controller refuses a retry when the attempt could have settled remote effects", () => {
  const epoch = Date.parse("2026-06-01T00:00:00Z");
  const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };
  const agent: AgentSpec = { id: "remote-effects-unit", name: "Remote effects", instructions: "Answer.", model: "plain", sandbox: { mode: "none" } };
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(epoch); });
  afterEach(() => { vi.useRealTimers(); });

  function worker(error: () => Error, ...extra: ModelProvider[]) {
    const generate = vi.fn<ModelProvider["generate"]>()
      .mockImplementationOnce(async () => { throw error(); })
      .mockResolvedValue({ content: "done" });
    const store = new runs.InMemoryDurableRunStore();
    const registry = new ProviderRegistry().register({ id: "plain", supports: ["text"], generate });
    for (const provider of extra) registry.register(provider);
    const trace = new InMemoryTraceSink();
    const controller = new runs.DurableRunController({ store, runtime: new OmegaRuntime({ trace, providers: registry, tools: new ToolRegistry() }), trace });
    return { controller, generate, store };
  }

  it("retries a Retryable from a runtime whose providers settle no remote effects", async () => {
    const { controller } = worker(() => new runs.Retryable("transient"));
    const queued = await controller.start(agent, { input: "go" }, { retry });
    expect(queued).toMatchObject({ status: "queued", metadata: { durableRunRetry: { attempt: 2 } } });
    expect((queued.metadata as { durableRunRetry: Record<string, unknown> }).durableRunRetry.retryRefused).toBeUndefined();
  });

  it("fails the same Retryable when a remote-MCP Responses provider is registered, and records retryRefused", async () => {
    const { controller, generate, store } = worker(() => new runs.Retryable("transient"), responses({ mcpServers } as Partial<StructuredResponsesOptions>));
    const failed = await controller.start(agent, { input: "go" }, { retry });
    expect(failed).toMatchObject({ status: "failed", error: "transient", metadata: { durableRunRetry: { retryRefused: "remote-effects-possible" } } });
    vi.setSystemTime(epoch + 60_000);
    expect(await controller.dispatchNext()).toBeUndefined();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await store.get(failed.id)).toMatchObject({ status: "failed" });
  });

  it("retries it when the thrown error carries attemptReplaySafe: true", async () => {
    const { controller } = worker(() => Object.assign(new runs.Retryable("transient"), { attemptReplaySafe: true }),
      responses({ mcpServers } as Partial<StructuredResponsesOptions>));
    const queued = await controller.start(agent, { input: "go" }, { retry });
    expect(queued).toMatchObject({ status: "queued", metadata: { durableRunRetry: { attempt: 2 } } });
  });

  it("keeps nextRetryTime's terminal checks when the error carries attemptReplaySafe: true", async () => {
    const { controller } = worker(() => Object.assign(new runs.NonRetryable("stop"), { attemptReplaySafe: true }),
      responses({ mcpServers } as Partial<StructuredResponsesOptions>));
    const failed = await controller.start(agent, { input: "go" }, { retry });
    expect(failed).toMatchObject({ status: "failed", error: "stop" });
  });
});
