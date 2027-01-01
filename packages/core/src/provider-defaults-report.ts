import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";
import { carryAppliedDefaultsReader, providerAppliedDefaults } from "./trace-context/embedding-telemetry-fields.js";
import { routeReasons } from "./agent-memory-selection-reasoning.js";

/** One default a provider turns on itself, as {@link modelProviderDefaults} reports it. */
export interface ModelProviderDefault {
  /** The option that names the default: `serverTools`, `promptCacheTtl`, `contextManagement` or `reasoningSummary`. */
  readonly name: string;
  /** What the request sends: the server tool names, the cache lifetime, the context-management edits or the summary mode. */
  readonly value: string;
  /** Set when the default is sent only on some requests: `"a reasoning effort is set"`. */
  readonly when?: string;
  /** How to turn it off for the way the provider was built, as the `model.requested` event's `appliedDefaults.optOut` names it. */
  readonly optOut: string;
  /**
   * What the default costs, as the Cost column of the billed-defaults table in the docs states it; for server tools,
   * only the clauses for the tools the request carries.
   */
  readonly cost: string;
}

/** The defaults a provider applies to an agent's requests; see {@link modelProviderDefaults}. */
export interface ModelProviderDefaultsReport {
  /** The vendor the defaults belong to: `anthropic` or `openai`. */
  readonly provider: string;
  /** The provider's own server tools the agent's requests carry, after `deniedTools` and the agent's tool list. */
  readonly serverTools: readonly string[];
  /** Each default the provider turns on itself, in the order the request names them. */
  readonly defaults: readonly ModelProviderDefault[];
  /** The defaults a `false` option or `OMEGA_ANTHROPIC_SERVER_TOOLS=off` turned off. */
  readonly optedOut: readonly string[];
}

// What each default costs. The billed-defaults table in docs/public-docs/get-started/first-real-model.md states the
// same text in its Cost column, and provider-defaults-report.test.ts holds the two equal.
const DEFAULT_COSTS: Readonly<Record<string, string>> = {
  promptCacheTtl: "One-hour cache writes cost twice the input rate",
  contextManagement: "Old thinking and tool results are cleared, which changes the cached prefix, and past 150,000 input tokens a billed compaction pass reads the prompt again and writes a summary",
  reasoningSummary: "A little more output text"
};
const SERVER_TOOL_COSTS: Readonly<Record<string, string>> = {
  web_search: "each search is billed per search on top of tokens",
  web_fetch: "fetched pages add input tokens"
};

/**
 * What each default in `names` costs, as the Cost column of the billed-defaults table states it: the same text
 * {@link modelProviderDefaults} reports as `cost`, and for `serverTools` only the clauses for the tools in `serverTools`.
 * A default that bills nothing extra is left out; `undefined` when none is left. The `model.requested` trace event's
 * `appliedDefaults.costs` comes from it.
 */
export function providerDefaultCosts(names: readonly string[], serverTools: readonly string[] = []): Readonly<Record<string, string>> | undefined {
  const entries = names.map((name) => [name, defaultCost(name, serverTools.join(", "))] as const).filter(([, cost]) => cost !== "");
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function defaultCost(name: string, value: string): string {
  if (name !== "serverTools") return (name === "promptCacheTtl" && value === "5m" ? FIVE_MINUTE_CACHE_COST : DEFAULT_COSTS[name]) ?? "";
  const clauses = value.split(", ").map((tool) => SERVER_TOOL_COSTS[tool]).filter((clause): clause is string => clause !== undefined);
  const text = clauses.join(", and ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Gives `to`, a provider that wraps `from`, the defaults `from` applies, so {@link modelProviderDefaults} and the
 * `model.requested` trace event's `appliedDefaults` read them through the wrapper. A wrapper that forwards each request
 * to `from` unchanged in what it sends to the vendor calls this once after it is built. No effect when `from` reports
 * no defaults.
 */
export function carryModelProviderDefaults(from: ModelProvider, to: ModelProvider): void {
  carryAppliedDefaultsReader(from, to);
}

// A later turn of a conversation: Anthropic's cache lifetime marks a conversation from its second request.
const LATER_TURN = [
  { role: "user", content: "." },
  { role: "assistant", content: "." },
  { role: "user", content: "." }
] as const;

/**
 * The provider defaults `provider` applies to `agent`'s requests, read from the request it builds, the same reader the
 * `model.requested` trace event's `appliedDefaults` comes from. Nothing is sent. A default the provider sends only
 * with a reasoning effort carries `when`; the reasoning summary is named only for a model that reasons, by the rule the
 * memory selector uses (`routeReasons`): the route's `reasoning: yes` capability, or a model id that
 * `MEMORY_SELECTOR_REASONING_ROUTE_PATTERNS` lists, such as the o-series or the gpt-5 class. Each default carries its `cost`. Undefined for a provider with no defaults (any provider other than
 * Anthropic's and OpenAI's), or when the request cannot be built.
 */
export function modelProviderDefaults(provider: ModelProvider, agent: AgentSpec): ModelProviderDefaultsReport | undefined {
  const request = (extra: Partial<ModelRequest>): ModelRequest => ({
    agent,
    messages: [{ role: "system", content: agent.instructions }, ...LATER_TURN.map((message) => ({ ...message }))],
    tools: [],
    modalities: agent.modalities ?? ["text"],
    ...extra
  });
  const plain = providerAppliedDefaults(provider, request({}), { hardBudget: false })?.appliedDefaults;
  const withEffort = providerAppliedDefaults(provider, request({ reasoningEffort: "medium" }), { hardBudget: false })?.appliedDefaults;
  // A provider whose only default needs a reasoning effort reports nothing for the plain request.
  const reported = plain ?? withEffort;
  if (reported === undefined) return undefined;
  const reasons = routeReasons(provider, modelIdOf(provider, agent));
  const defaults: ModelProviderDefault[] = [];
  for (const [applied, when] of [[plain, undefined], [withEffort, "a reasoning effort is set"]] as const) {
    const optOut = applied === undefined ? undefined : own(applied, "optOut");
    if (applied === undefined || optOut === null || typeof optOut !== "object" || Array.isArray(optOut)) continue;
    for (const [name, off] of Object.entries(optOut)) {
      if (typeof off !== "string" || defaults.some((entry) => entry.name === name)) continue;
      if (name === "reasoningSummary" && !reasons) continue; // a model that does not reason sends no summary it could bill
      const value = defaultValue(applied, name);
      defaults.push({ name, value, ...(when !== undefined ? { when } : {}), optOut: off, cost: defaultCost(name, value) });
    }
  }
  return {
    provider: text(own(reported, "provider")) || provider.id,
    serverTools: strings(own(reported, "serverTools")),
    defaults,
    optedOut: strings(own(reported, "optedOut"))
  };
}

/** The model id the provider sends: its route's, its request model, or the agent's model without its vendor. */
function modelIdOf(provider: ModelProvider, agent: AgentSpec): string | undefined {
  const routed = provider.route?.modelId ?? provider.requestModel;
  if (typeof routed === "string" && routed !== "") return routed;
  const model = agent.model;
  return typeof model === "string" ? model.slice(model.indexOf(":") + 1) : undefined;
}

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function defaultValue(applied: Readonly<Record<string, unknown>>, name: string): string {
  switch (name) {
    case "serverTools": return strings(own(applied, "serverTools")).join(", ");
    case "promptCacheTtl": return text(own(applied, "cacheTtl"));
    case "contextManagement": return strings(own(applied, "contextManagement")).join(", ");
    case "reasoningSummary": return text(own(applied, "reasoningSummary"));
    default: return "";
  }
}

const FIVE_MINUTE_CACHE_COST = "Cache writes cost 1.25 times the input rate";
