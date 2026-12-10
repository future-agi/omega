/**
 * Vendor list prices: the price of each model Omega prices, with the public page it was read from. This is Omega's
 * one price table: every other table of model prices in `@omega/core` is derived from it.
 *
 * Every entry is the vendor's own list price for a standard, on-demand request (not batch, flex,
 * priority, provisioned throughput or a negotiated rate), in US dollars per million tokens, read signed
 * out from `source.url` on `source.accessed` (a UTC date). `model-list-prices.test.ts` compares every
 * entry with `model-list-prices.fixture.ts`, a pinned snapshot of the values on those pages, so a price
 * changes here only together with a new reading of its page.
 *
 * Two surfaces use the list:
 * - the entries marked `builtIn`, Gemini 3.5 Flash on Vertex AI and GLM-5 on Vertex AI's model-as-a-service
 *   route, are the prices a spend budget with no `priceTable` uses: `OMEGA_KNOWN_MODEL_PRICES` and
 *   `knownModelPrice` in `spend-budget.ts` are derived from them (the same objects, not a copy);
 * - `omega chat` reads every entry ({@link modelListPrice}) for `/cost` and `--cost-budget-usd`.
 *
 * Left out on purpose:
 * - models whose rate depends on the prompt's length (Gemini 2.5 Pro and GPT-5.5 above 200,000 and
 *   272,000 input tokens, Claude Haiku 5.5 above 100,000): one rate per token class would misprice a
 *   long prompt, and a chat turn's usage sums several calls, so the tier cannot be told afterwards;
 * - models no price page lists: `gemini-3.5-flash` on the Gemini API (`google:`), whose price page
 *   does not list it, and Gemini 3.5 Pro, which no Google price page lists.
 *
 * Every input token of a call is priced at the entry's text rate. Two vendors charge more for audio
 * input: the Gemini API for `gemini-2.5-flash` ($1.00 against $0.30) and OpenRouter for
 * `google/gemini-3.5-flash` ($3.00 against $1.50). A cache write is charged at the input rate unless the
 * entry sets `cacheWritePerMillionUsd`.
 */
import type { OmegaModelPrice } from "./spend-budget.js";

/** Where one list price was read. */
export interface OmegaModelListPriceSource {
  /** The vendor that publishes the price. */
  readonly vendor: string;
  /** The vendor's public price page, read signed out. */
  readonly url: string;
  /** The day the page was read, as `YYYY-MM-DD` in UTC. */
  readonly accessed: string;
  /** The table and row of that page the price is read from, in the page's own words. */
  readonly row: string;
}

/** One vendor list price and the provider ids it applies to. */
export interface OmegaModelListPrice {
  /**
   * The provider ids the price applies to: the `vendor:model` spec a provider is built under (by
   * `createProviderFromModel`, or by the agent harness for `vertex-maas:`). A Vertex AI id ending `@<region>`
   * stands for that model in every region but `global`.
   */
  readonly ids: readonly string[];
  /** The price, per million tokens. */
  readonly price: OmegaModelPrice;
  /** The page the price was read from. */
  readonly source: OmegaModelListPriceSource;
  /** True when a spend budget with no `priceTable` uses the price (`OMEGA_KNOWN_MODEL_PRICES`, `knownModelPrice`). */
  readonly builtIn: boolean;
}

/** The placeholder a Vertex AI id ends with when its price covers every region but `global`. */
export const VERTEX_REGION_PLACEHOLDER = "<region>";

const ACCESSED = "2026-10-24";

const VERTEX_AI = Object.freeze({
  vendor: "Google Cloud",
  url: "https://cloud.google.com/gemini-enterprise-agent-platform/generative-ai/pricing",
  accessed: ACCESSED
});
const OPENROUTER = Object.freeze({ vendor: "OpenRouter", url: "https://openrouter.ai/google/gemini-3.5-flash", accessed: ACCESSED });
const ANTHROPIC = Object.freeze({ vendor: "Anthropic", url: "https://platform.claude.com/docs/en/about-claude/pricing", accessed: ACCESSED });
const OPENAI = Object.freeze({ vendor: "OpenAI", url: "https://developers.openai.com/api/docs/pricing", accessed: ACCESSED });
const GEMINI_API = Object.freeze({ vendor: "Google AI for Developers", url: "https://ai.google.dev/gemini-api/docs/pricing", accessed: ACCESSED });

function entry(
  ids: readonly string[],
  price: OmegaModelPrice,
  source: Omit<OmegaModelListPriceSource, "row">,
  row: string,
  builtIn = false
): OmegaModelListPrice {
  return Object.freeze({ ids: Object.freeze([...ids]), price: Object.freeze({ ...price }), source: Object.freeze({ ...source, row }), builtIn });
}

/** Both prefixes Omega accepts for an Anthropic model. */
function claude(model: string): readonly string[] {
  return [`anthropic:${model}`, `claude:${model}`];
}

function anthropicPrice(input: number, output: number, cacheWrite5m: number, cacheHit: number): OmegaModelPrice {
  // Omega's Anthropic provider marks its cache points `{ type: "ephemeral" }`, the 5-minute cache.
  return { inputPerMillionUsd: input, outputPerMillionUsd: output, cacheWritePerMillionUsd: cacheWrite5m, cacheReadPerMillionUsd: cacheHit };
}

function openaiPrice(input: number, output: number, cachedInput: number): OmegaModelPrice {
  return { inputPerMillionUsd: input, outputPerMillionUsd: output, cacheReadPerMillionUsd: cachedInput };
}

const ANTHROPIC_ROW = "Model pricing: Base input tokens, 5m cache writes, Cache hits and refreshes, Output tokens";
const OPENAI_ROW = "Standard: Input, Output, Cached input";

/**
 * Every list price Omega carries, read from the vendors' public price pages on 2026-10-24 (UTC). The `builtIn`
 * prices come first: Gemini 3.5 Flash on Vertex AI, Omega's house model, then GLM-5 on Vertex AI model-as-a-service
 * (global route only: the page gives no regional GLM rate, so `vertex-maas:...@<region>` stays unpriced).
 */
export const OMEGA_MODEL_LIST_PRICES: readonly OmegaModelListPrice[] = Object.freeze([
  entry(["vertex:gemini-3.5-flash", "vertex:gemini-3.5-flash@global"],
    { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15 },
    VERTEX_AI, "Gemini 3 Standard: Gemini 3.5 Flash, Global (input, cached input, text output)", true),
  entry([`vertex:gemini-3.5-flash@${VERTEX_REGION_PLACEHOLDER}`],
    { inputPerMillionUsd: 1.65, outputPerMillionUsd: 9.9, cacheReadPerMillionUsd: 0.165 },
    VERTEX_AI, "Gemini 3 Standard: Gemini 3.5 Flash, Non-global (input, cached input, text output)", true),
  entry(["vertex-maas:zai-org/glm-5-maas", "vertex-maas:zai-org/glm-5-maas@global"],
    { inputPerMillionUsd: 1, outputPerMillionUsd: 3.2, cacheReadPerMillionUsd: 0.1 }, VERTEX_AI, "GLM's models: GLM-5 (Input, Output, Cache Hit)", true),
  entry(["openrouter:google/gemini-3.5-flash"],
    { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9, cacheReadPerMillionUsd: 0.15, cacheWritePerMillionUsd: 0.08333 },
    OPENROUTER, "How much does Gemini 3.5 Flash cost? (input, output, Cache Read, Cache Write)"),
  entry(claude("claude-fable-5-1"), anthropicPrice(10, 50, 12.5, 0.25), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Fable 5.1`),
  entry(claude("claude-fable-5"), anthropicPrice(10, 50, 12.5, 1), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Fable 5`),
  entry(claude("claude-opus-5-5"), anthropicPrice(4, 20, 5, 0.2), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Opus 5.5`),
  entry(claude("claude-opus-5"), anthropicPrice(5, 25, 6.25, 0.5), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Opus 5`),
  entry(claude("claude-opus-4-8"), anthropicPrice(5, 25, 6.25, 0.5), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Opus 4.8`),
  entry(claude("claude-sonnet-5-5"), anthropicPrice(2, 10, 2.5, 0.1), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Sonnet 5.5`),
  entry(claude("claude-sonnet-5"), anthropicPrice(2, 10, 2.5, 0.2), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Sonnet 5`),
  entry(claude("claude-sonnet-4-6"), anthropicPrice(3, 15, 3.75, 0.3), ANTHROPIC, `${ANTHROPIC_ROW}: Claude Sonnet 4.6`),
  entry([...claude("claude-haiku-4-5"), ...claude("claude-haiku-4-5-20251001")], anthropicPrice(1, 5, 1.25, 0.1), ANTHROPIC,
    `${ANTHROPIC_ROW}: Claude Haiku 4.5`),
  entry(["openai:gpt-5"], openaiPrice(1.25, 10, 0.125), OPENAI, `${OPENAI_ROW}: gpt-5`),
  entry(["openai:gpt-5-mini"], openaiPrice(0.25, 2, 0.025), OPENAI, `${OPENAI_ROW}: gpt-5-mini`),
  entry(["openai:gpt-5-nano"], openaiPrice(0.05, 0.4, 0.005), OPENAI, `${OPENAI_ROW}: gpt-5-nano`),
  entry(["openai:gpt-4.1"], openaiPrice(2, 8, 0.5), OPENAI, `${OPENAI_ROW}: gpt-4.1`),
  entry(["openai:gpt-4.1-mini"], openaiPrice(0.4, 1.6, 0.1), OPENAI, `${OPENAI_ROW}: gpt-4.1-mini`),
  entry(["openai:gpt-4.1-nano"], openaiPrice(0.1, 0.4, 0.025), OPENAI, `${OPENAI_ROW}: gpt-4.1-nano`),
  entry(["openai:gpt-4o"], openaiPrice(2.5, 10, 1.25), OPENAI, `${OPENAI_ROW}: gpt-4o`),
  entry(["openai:gpt-4o-mini"], openaiPrice(0.15, 0.6, 0.075), OPENAI, `${OPENAI_ROW}: gpt-4o-mini`),
  entry(["openai:o4-mini"], openaiPrice(1.1, 4.4, 0.275), OPENAI, `${OPENAI_ROW}: o4-mini`),
  entry(["google:gemini-2.5-flash", "gemini:gemini-2.5-flash"],
    { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5, cacheReadPerMillionUsd: 0.03 },
    GEMINI_API, "Gemini 2.5 Flash, Standard, Paid Tier (input and context caching: text / image / video; output)")
]);

const VERTEX_REGIONAL_ID = /^(vertex:[^@\s]+)@([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/i;

/**
 * The vendor list price for a provider id, from every entry of {@link OMEGA_MODEL_LIST_PRICES}, or
 * `undefined` when Omega carries none: an exact id, or a Vertex AI id ending `@<location>`, which takes
 * the model's `global` price for `@global` and its regional price for any other location. A regional id
 * is matched without regard to case, as `knownModelPrice` matches it. This is the lookup `omega chat`
 * prices its turns with; a spend budget with no `priceTable` knows only the `builtIn` prices.
 */
export function modelListPrice(providerId: string): OmegaModelPrice | undefined {
  for (const listed of OMEGA_MODEL_LIST_PRICES) {
    if (listed.ids.includes(providerId) && !providerId.endsWith(`@${VERTEX_REGION_PLACEHOLDER}`)) return listed.price;
  }
  const regional = VERTEX_REGIONAL_ID.exec(providerId);
  if (regional === null) return undefined;
  const base = regional[1]!.toLowerCase();
  const wanted = regional[2]!.toLowerCase() === "global" ? [base, `${base}@global`] : [`${base}@${VERTEX_REGION_PLACEHOLDER}`];
  for (const listed of OMEGA_MODEL_LIST_PRICES) {
    if (listed.ids.some((id) => wanted.includes(id.toLowerCase()))) return listed.price;
  }
  return undefined;
}
