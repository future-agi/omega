import { afterEach, describe, expect, it, type MockInstance, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  createRunCappedModelProvider,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  StructuredResponsesProvider,
  type ModelProvider,
  type ModelRequest,
  type ModelToolSchema,
  type OmegaSpendBudgetLedger
} from "./index.js";
import { providerAppliedDefaults, providerAppliedDefaultsReaders } from "./trace-context/embedding-telemetry-fields.js";

// Reading the defaults a provider applies to a request builds the request body the provider would send. The runtime
// does this once per model request, so it must have no side effects: no network call, no token resolution, no spend
// reservation or settlement, no warning, no change to the provider's own state and none to the request passed in.

const RUNS = 50;
const PRICE = { inputPerMillionUsd: 3, outputPerMillionUsd: 15 };
const PRICES = { "anthropic-purity": PRICE, "openai-purity": PRICE, "claude-sonnet-4-5": PRICE, "o4-mini": PRICE };

type Spies = {
  readonly fetchCalls: () => number;
  readonly tokenCalls: () => number;
  readonly fetch: typeof fetch;
  readonly token: () => string;
};

function spies(reply: () => Response): Spies {
  let fetchCalls = 0;
  let tokenCalls = 0;
  return {
    fetchCalls: () => fetchCalls,
    tokenCalls: () => tokenCalls,
    fetch: (async () => { fetchCalls += 1; return reply(); }) as unknown as typeof fetch,
    token: () => { tokenCalls += 1; return "sk-purity-fixture-0123456789"; }
  };
}

function anthropicReply(): Response {
  return Response.json({
    id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-4-5",
    content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 }
  });
}

function openaiReply(): Response {
  return Response.json({
    id: "resp_1", object: "response", status: "completed", model: "o4-mini",
    output: [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 }
  });
}

const WEATHER: ModelToolSchema = {
  name: "get_weather", description: "Forecast for a city.",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false }
};
const LOOKUP: ModelToolSchema = {
  name: "lookup", description: "Look a word up.",
  inputSchema: { type: "object", properties: { word: { type: "string" } }, required: ["word"], additionalProperties: false }
};

function request(model: string, extra: Partial<ModelRequest> & { readonly deniedTools?: readonly string[] } = {}): ModelRequest {
  const { deniedTools, ...rest } = extra;
  return {
    agent: { id: "purity", name: "purity", instructions: "Answer briefly.", model, ...(deniedTools !== undefined ? { deniedTools } : {}) },
    messages: [
      { role: "system", content: "Answer briefly." },
      { role: "user", content: "What is the weather in Paris?" },
      { role: "assistant", content: "Sunny." },
      { role: "user", content: "And in Rome?" }
    ],
    tools: [WEATHER, LOOKUP],
    modalities: ["text"],
    maxOutputTokens: 64,
    ...rest
  } as ModelRequest;
}

/** Freezes plain data all the way down, so a write to the request throws instead of needing to be spotted. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key]);
  }
  return value;
}

/** The requests each provider reads: tools, no tools, a reasoning effort, a chain, a denied web search, and all of them at once. */
function requests(model: string, chained: boolean): Record<string, ModelRequest> {
  return deepFreeze({
    tools: request(model),
    emptyTools: request(model, { tools: [] }),
    reasoning: request(model, { reasoningEffort: "high" }),
    ...(chained ? { chained: request(model, { responsesChain: { previousResponseId: "resp_prev", newMessagesFrom: 3 } }) } : {}),
    deniedSearch: request(model, { deniedTools: ["web_search"] }),
    all: request(model, {
      reasoningEffort: "medium",
      deniedTools: ["web_search", "web_fetch"],
      ...(chained ? { responsesChain: { previousResponseId: "resp_prev", newMessagesFrom: 2 } } : {})
    })
  });
}

/**
 * A canonical, order-preserving rendering of plain data: objects, arrays, Maps, Sets, primitives. Functions are
 * left out and their paths recorded in `skipped`; accessors are read through (they are plain getters of state).
 */
function render(value: unknown, path: string, skipped: string[], seen = new WeakSet<object>()): unknown {
  if (typeof value === "function") { skipped.push(path); return "[function]"; }
  if (typeof value === "bigint") return `${value}n`;
  if (value === undefined) return "[undefined]";
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[cycle]";
  seen.add(value);
  try {
    if (value instanceof Map) return { "[Map]": [...value.entries()].map(([key, entry], index) => [render(key, `${path}<key ${index}>`, skipped, seen), render(entry, `${path}<${index}>`, skipped, seen)]) };
    if (value instanceof Set) return { "[Set]": [...value].map((entry, index) => render(entry, `${path}{${index}}`, skipped, seen)) };
    if (value instanceof RegExp) return `[RegExp ${String(value)}]`;
    if (Array.isArray(value)) return value.map((entry, index) => render(entry, `${path}[${index}]`, skipped, seen));
    const out: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!descriptor.enumerable) continue;
      const name = typeof key === "symbol" ? `[${String(key)}]` : key;
      out[name] = render((value as Record<PropertyKey, unknown>)[key], `${path}.${name}`, skipped, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * The provider's own enumerable data fields, rendered, plus the own non-enumerable data fields of the provider and of
 * its `options` (the hidden key field); and which fields were compared and which skipped as functions.
 */
function snapshotState(provider: object): { readonly state: string; readonly compared: readonly string[]; readonly skipped: readonly string[] } {
  const skipped: string[] = [];
  const compared: string[] = [];
  const out: Record<string, unknown> = {};
  const hidden = (owner: object, prefix: string): void => {
    for (const key of Reflect.ownKeys(owner)) {
      const descriptor = Object.getOwnPropertyDescriptor(owner, key)!;
      if (descriptor.enumerable || !("value" in descriptor) || typeof descriptor.value === "function") continue;
      const name = `${prefix}${typeof key === "symbol" ? `[${String(key)}]` : key} (non-enumerable)`;
      compared.push(name);
      out[name] = render(descriptor.value, name, skipped);
    }
  };
  hidden(provider, "");
  const options = (provider as { readonly options?: unknown }).options;
  if (options !== null && typeof options === "object") hidden(options, "options.");
  for (const key of Reflect.ownKeys(provider)) {
    const descriptor = Object.getOwnPropertyDescriptor(provider, key)!;
    if (!descriptor.enumerable) continue;
    const name = typeof key === "symbol" ? `[${String(key)}]` : key;
    const value = (provider as Record<PropertyKey, unknown>)[key];
    if (typeof value === "function") { skipped.push(name); continue; }
    compared.push(name);
    out[name] = render(value, name, skipped);
  }
  return { state: JSON.stringify(out), compared, skipped };
}

function clone(value: ModelRequest): string {
  return JSON.stringify(render(value, "request", []));
}

function ledgerSpies(): { readonly ledger: OmegaSpendBudgetLedger; readonly reserve: MockInstance; readonly settle: MockInstance } {
  const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000, reserveOutputTokens: 64, priceTable: PRICES } });
  return { ledger, reserve: vi.spyOn(ledger, "reserve") as unknown as MockInstance, settle: vi.spyOn(ledger, "settle") as unknown as MockInstance };
}

type Built = { readonly inner: object; readonly outer: ModelProvider; readonly spies: Spies; readonly ledgers: ReturnType<typeof ledgerSpies>[] };

function anthropic(layers: "bare" | "budgeted" | "runCapped"): Built {
  const wire = spies(anthropicReply);
  const inner = new AnthropicMessagesProvider({
    id: "anthropic-purity", model: "claude-sonnet-4-5", authMode: "apiKey", token: wire.token, fetch: wire.fetch,
    baseUrl: "https://api.anthropic.com", promptCacheTtl: "1h", defaultHeaders: { "anthropic-beta": "files-api-2025-04-14", "x-fixture": "1" },
    thinkingEffort: "high"
  } as never);
  return wrap(inner, wire, layers);
}

function openai(layers: "bare" | "budgeted" | "runCapped", extra: Record<string, unknown> = {}): Built {
  const wire = spies(openaiReply);
  const inner = new StructuredResponsesProvider({
    id: "openai-purity", model: "o4-mini", baseUrl: "https://api.openai.com/v1", token: wire.token, apiKey: "sk-purity-static",
    fetch: wire.fetch, reasoningEffort: "low", reasoningSummary: "auto", stream: false,
    defaultHeaders: { "x-fixture": "1" }, promptCacheRetention: "24h", ...extra
  } as never);
  return wrap(inner, wire, layers);
}

/** OpenAI with its hosted web search on, so a denied `web_search` drops it from the body the reader builds. */
function openaiHostedSearch(layers: "bare" | "budgeted" | "runCapped"): Built {
  return openai(layers, { hostedTools: { webSearch: { filters: { allowed_domains: ["example.com", "example.org"] }, search_context_size: "low" } } });
}

function wrap(inner: ModelProvider, wire: Spies, layers: "bare" | "budgeted" | "runCapped"): Built {
  if (layers === "bare") return { inner, outer: inner, spies: wire, ledgers: [] };
  const shared = ledgerSpies();
  const budgeted = createSpendBudgetedModelProvider(inner, shared.ledger);
  if (layers === "budgeted") return { inner, outer: budgeted, spies: wire, ledgers: [shared] };
  const run = ledgerSpies();
  return { inner, outer: createRunCappedModelProvider(budgeted, run.ledger), spies: wire, ledgers: [shared, run] };
}

// A spend ledger refuses a hosted web search before dispatch (no price for a search), so that route's control send runs
// unwrapped; the other two routes show the ledger spies are wired.
const CASES = [
  { name: "AnthropicMessagesProvider", build: anthropic, model: "anthropic-purity", chained: false, controls: ["bare", "runCapped"], searches: true },
  { name: "StructuredResponsesProvider", build: (layers: "bare" | "budgeted" | "runCapped") => openai(layers), model: "openai-purity", chained: true, controls: ["bare", "runCapped"], searches: false },
  { name: "StructuredResponsesProvider with hosted web search", build: openaiHostedSearch, model: "openai-purity", chained: true, controls: ["bare"], searches: true }
] as const;

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe.each(CASES)("$name: reading the applied defaults has no side effects", ({ build, model, chained, controls, searches }) => {
  it.each(["bare", "budgeted", "runCapped"] as const)("%s: 50 reads per hint and request: no fetch, token, ledger or warning; state, result and request unchanged", (layers) => {
    const built = build(layers);
    // Wrappers carry the inner provider's reader rather than adding their own: the read runs on the inner provider.
    expect(providerAppliedDefaultsReaders.get(built.outer)).toBe(providerAppliedDefaultsReaders.get(built.inner as ModelProvider));
    let globalFetchCalls = 0;
    vi.stubGlobal("fetch", (async () => { globalFetchCalls += 1; throw new Error("no network in a defaults read"); }) as unknown as typeof fetch);
    const warn = vi.spyOn(process, "emitWarning");
    const consoleWarn = vi.spyOn(console, "warn");
    const consoleError = vi.spyOn(console, "error");
    const ledgersBefore = built.ledgers.map(({ ledger }) => JSON.stringify([ledger.snapshot(), ledger.reservedSnapshot()]));
    const before = snapshotState(built.inner);
    expect(before.compared.length).toBeGreaterThan(5);
    for (const [label, req] of Object.entries(requests(model, chained))) {
      const reqBefore = clone(req);
      for (const hardBudget of [false, true]) {
        const first = providerAppliedDefaults(built.outer, req, { hardBudget });
        expect(first, `${label} hardBudget=${hardBudget}`).toBeDefined();
        const firstJson = JSON.stringify(first);
        for (let run = 1; run < RUNS; run += 1) {
          expect(JSON.stringify(providerAppliedDefaults(built.outer, req, { hardBudget })), `${label} hardBudget=${hardBudget} run ${run}`).toBe(firstJson);
        }
      }
      expect(clone(req), `${label}: request mutated`).toBe(reqBefore);
    }
    expect(built.spies.fetchCalls()).toBe(0);
    expect(globalFetchCalls).toBe(0);
    expect(built.spies.tokenCalls()).toBe(0);
    expect(built.ledgers.map(({ ledger }) => JSON.stringify([ledger.snapshot(), ledger.reservedSnapshot()]))).toEqual(ledgersBefore);
    for (const { reserve, settle } of built.ledgers) {
      expect(reserve).not.toHaveBeenCalled();
      expect(settle).not.toHaveBeenCalled();
    }
    expect(warn).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    const after = snapshotState(built.inner);
    expect(after.compared).toEqual(before.compared);
    expect(after.state).toBe(before.state);
  });

  it("the reads see defaults: the requests apply some, so the purity checks cover the body building", () => {
    const built = build("bare");
    const applied = providerAppliedDefaults(built.outer, requests(model, chained).tools!, { hardBudget: false });
    expect(applied?.appliedDefaults).toBeDefined();
    expect(applied!.toolCount).toBeGreaterThan(0);
    // Where the route sends a web search, the denied-search request runs the deny path: one server tool fewer.
    const denied = providerAppliedDefaults(built.outer, requests(model, chained).deniedSearch!, { hardBudget: false });
    if (searches) expect(denied!.serverToolCount).toBe(applied!.serverToolCount - 1);
    else expect(applied!.serverToolCount).toBe(0);
  });

  it.each([...controls])("%s control: a real send calls fetch once, resolves the token and reserves and settles on each ledger", async (layers) => {
    const built = build(layers);
    const response = await built.outer.generate(request(model));
    expect(response.content).toBe("ok");
    expect(built.spies.fetchCalls()).toBe(1);
    expect(built.spies.tokenCalls()).toBeGreaterThan(0);
    for (const { reserve, settle } of built.ledgers) {
      expect(reserve).toHaveBeenCalledTimes(1);
      expect(settle).toHaveBeenCalledTimes(1);
    }
  });
});

it("records which instance fields the purity checks compare", () => {
  for (const { name, build } of CASES) {
    const { compared, skipped } = snapshotState(build("bare").inner);
    // Printed for the proof record; the assertions are above.
    console.info(`${name} compared: ${compared.join(", ")}`);
    console.info(`${name} skipped functions: ${skipped.join(", ")}`);
    expect(compared).toEqual(expect.arrayContaining(["options", "hardBudgeted"]));
  }
  expect(snapshotState(anthropic("bare").inner).compared).toEqual(expect.arrayContaining(["betas", "serverTools", "defaultServerTools", "cacheWriteTtl"]));
  expect(snapshotState(openai("bare").inner).compared).toEqual(expect.arrayContaining(["bodyOptions", "hostedToolList", "summaryRefused", "defaultTierRefused", "conversation", "options.apiKey (non-enumerable)"]));
});
