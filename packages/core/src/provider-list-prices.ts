/**
 * More rows of Omega's one price table, `OMEGA_MODEL_LIST_PRICES` (model-list-prices.ts), which spreads them in: the default
 * model of each provider whose own page prints a price per token, and the models its picker offers first. Each is the
 * vendor's standard, on-demand price in US dollars per million tokens, read signed out from the page on the day its row
 * names; `provider-list-prices.fixture.ts` quotes every page.
 *
 * A row applies to that provider alone. It is not a built-in price of a spend budget, and a provider that declares no route
 * is never priced by it, unless its last field is `true`: one model name can cost something else at another host, and
 * a spend budget does not apply a dearer rate for long prompts.
 *
 * A default model with no row here has no price per token in US dollars on a page anyone can read. The reason for each is
 * in `provider-list-prices.test.ts`.
 */
import type { OmegaModelListPrice } from "./model-list-prices.js";
import type { OmegaModelPrice } from "./spend-budget.js";
/** A price: input, output, cached input, cache write. Without a cached rate, cached input counts at the input rate. */
function usd(
  input: number,
  output: number,
  cachedInput?: number,
  cacheWrite?: number,
): OmegaModelPrice {
  return Object.freeze({
    inputPerMillionUsd: input,
    outputPerMillionUsd: output,
    ...(cachedInput !== undefined ? { cacheReadPerMillionUsd: cachedInput } : {}),
    ...(cacheWrite !== undefined ? { cacheWritePerMillionUsd: cacheWrite } : {}),
  });
}
type Row = readonly [ids: readonly string[], price: OmegaModelPrice, row: string, builtIn?: true];
function listed(
  vendor: string,
  url: string,
  accessed: string,
  rows: readonly Row[],
): readonly OmegaModelListPrice[] {
  return rows.map(([ids, price, row, builtIn]) =>
    Object.freeze({
      ids: Object.freeze([...ids]),
      price,
      source: Object.freeze({ vendor, url, accessed, row }),
      builtIn: builtIn === true,
    }),
  );
}
export const PROVIDER_LIST_PRICES: readonly OmegaModelListPrice[] = Object.freeze([
  ...listed("Groq", "https://console.groq.com/docs/model/openai/gpt-oss-120b.md", "2026-12-23", [
    [
      ["groq:openai/gpt-oss-120b"],
      usd(0.33, 0.71, 0.17),
      "PRICING: Input, Cached Input, Output: openai/gpt-oss-120b",
    ],
  ]),
  ...listed("Groq", "https://console.groq.com/docs/model/openai/gpt-oss-20b.md", "2026-12-23", [
    [
      ["groq:openai/gpt-oss-20b"],
      usd(0.17, 0.36, 0.09),
      "PRICING: Input, Cached Input, Output: openai/gpt-oss-20b",
    ],
  ]),
  ...listed(
    "Groq",
    "https://console.groq.com/docs/model/openai/gpt-oss-safeguard-20b.md",
    "2026-12-23",
    [
      [
        ["groq:openai/gpt-oss-safeguard-20b"],
        usd(0.17, 0.36, 0.09),
        "PRICING: Input, Cached Input, Output: openai/gpt-oss-safeguard-20b",
      ],
    ],
  ),
  ...listed("Groq", "https://console.groq.com/docs/model/qwen/qwen3.8-27b.md", "2026-12-23", [
    [["groq:qwen/qwen3.8-27b"], usd(0.8, 4), "PRICING: Input, Output: qwen/qwen3.8-27b"],
  ]),
  ...listed("xAI", "https://docs.grok.com/developers/models.md", "2026-12-23", [
    [
      ["xai:grok-4.3"],
      usd(1.25, 2.5, 0.2),
      "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.3",
    ],
    [
      ["xai:grok-4.7"],
      usd(2, 6, 0.5),
      "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.7",
    ],
    [
      ["xai:grok-4.6"],
      usd(2, 6, 0.5),
      "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.6",
    ],
    [
      ["xai:grok-4.5"],
      usd(2, 6, 0.3),
      "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.5",
    ],
    [
      ["xai:grok-4.20-0309-reasoning"],
      usd(1.25, 2.5, 0.2),
      "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.20-0309-reasoning",
    ],
    [
      ["xai:grok-4.20-0309-non-reasoning"],
      usd(1.25, 2.5, 0.2),
      "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.20-0309-non-reasoning",
    ],
  ]),
  ...listed("Mistral AI", "https://docs.mistral.ai/models/mistral-large-4-0.md", "2026-12-23", [
    [
      ["mistral:mistral-large-latest", "mistral:mistral-large-4"],
      usd(0.7, 2.1, 0.07),
      "Pricing: Input, Cached input, Output: Mistral Large 4 (what mistral-large-latest names on that day)",
    ],
  ]),
  ...listed(
    "Mistral AI",
    "https://docs.mistral.ai/models/mistral-small-4-0-26-03.md",
    "2026-12-23",
    [
      [
        ["mistral:mistral-small-latest", "mistral:mistral-small-2603"],
        usd(0.15, 0.6),
        "Pricing: Input, Output: Mistral Small 4 (what mistral-small-latest names on that day)",
      ],
    ],
  ),
  ...listed("Mistral AI", "https://docs.mistral.ai/models/mistral-5-flash.md", "2026-12-23", [
    [
      ["mistral:mistral-5-flash"],
      usd(0.21, 0.6, 0.025),
      "Pricing: Input, Cached input, Output: Mistral 5 Flash",
    ],
  ]),
  ...listed("Mistral AI", "https://docs.mistral.ai/models/mistral-5-nano.md", "2026-12-23", [
    [
      ["mistral:mistral-5-nano"],
      usd(0.105, 0.3, 0.0125),
      "Pricing: Input, Cached input, Output: Mistral 5 Nano",
    ],
  ]),
  ...listed("Mistral AI", "https://docs.mistral.ai/models/zai-glm-5-4.md", "2026-12-23", [
    [["mistral:zai-glm-5-4"], usd(1.4, 4.4, 0.18), "Pricing: Input, Cached input, Output: GLM-5.4"],
  ]),
  ...listed("Mistral AI", "https://docs.mistral.ai/models/zai-glm-5-3.md", "2026-12-23", [
    [["mistral:zai-glm-5-3"], usd(1.4, 4.4, 0.14), "Pricing: Input, Cached input, Output: GLM 5.3"],
  ]),
  ...listed("Mistral AI", "https://docs.mistral.ai/models/zai-glm-5-3-flash.md", "2026-12-23", [
    [
      ["mistral:zai-glm-5-3-flash"],
      usd(0.15, 0.5, 0.03),
      "Pricing: Input, Cached input, Output: GLM 5.3 Flash",
    ],
  ]),
  ...listed(
    "Mistral AI",
    "https://docs.mistral.ai/models/deepseek-v4-flash-1017.md",
    "2026-12-23",
    [
      [
        ["mistral:deepseek-v4-1-flash-1017"],
        usd(0.3, 1.2, 0.007),
        "Pricing: Input, Cached input, Output: DeepSeek V4.1 Flash 1017",
      ],
    ],
  ),
  ...listed(
    "Alibaba Cloud",
    "https://www.alibabacloud.com/help/en/model-studio/model-pricing.md",
    "2026-12-23",
    [
      [
        ["qwen:qwen4-max"],
        usd(1.5, 4.5),
        "Singapore, International: Input unit price, Output unit price: qwen4-max",
      ],
      [
        ["qwen:qwen-max"],
        usd(1.6, 6.4),
        "Singapore, International: Input unit price, Output unit price: qwen-max",
      ],
      [
        ["qwen:qwen3.8-max"],
        usd(2, 6),
        "Singapore, International: Input unit price, Output unit price: qwen3.8-max",
      ],
      [
        ["qwen:qwen3.8-flash"],
        usd(0.15, 0.47),
        "Singapore, International: Input unit price, Output unit price: qwen3.8-flash",
      ],
    ],
  ),
  ...listed("Moonshot AI", "https://platform.kimi.ai/docs/pricing/chat", "2026-12-23", [
    [
      ["moonshot:kimi-k3.1-pro"],
      usd(2, 10, 0.2, 2),
      "K3 Series Models: Input, Output, Cached Input, 5m writes: kimi-k3.1-pro",
    ],
    [
      ["moonshot:kimi-k3.1-pro-highspeed"],
      usd(4, 20, 0.2, 4),
      "K3 Series Models: Input, Output, Cached Input, 5m writes: kimi-k3.1-pro-highspeed",
    ],
    [
      ["moonshot:kimi-k3"],
      usd(3, 15, 0.3, 3),
      "K3 Series Models: Input, Output, Cached Input, 5m writes: kimi-k3",
    ],
  ]),
  ...listed("Z.AI", "https://docs.z.ai/guides/overview/pricing.md", "2026-12-23", [
    [
      ["zai:glm-5.3-flashx"],
      usd(0.37, 1.25, 0.075),
      "Models: Input, Cached Input, Output: GLM-5.3-FlashX",
    ],
    [["zai:glm-5.4"], usd(1.4, 4.4, 0.26), "Models: Input, Cached Input, Output: GLM-5.4"],
    [
      ["zai:glm-5.3-flashx-legal"],
      usd(0.37, 1.25, 0.075),
      "Models: Input, Cached Input, Output: GLM-5.3-FlashX-Legal",
    ],
    [
      ["zai:glm-5.3-flash"],
      usd(0.15, 0.5, 0.03),
      "Models: Input, Cached Input, Output: GLM-5.3-Flash",
    ],
    [["zai:glm-5.3"], usd(1.4, 4.4, 0.26), "Models: Input, Cached Input, Output: GLM-5.3"],
    [["zai:glm-5.2"], usd(1.4, 4.4, 0.26), "Models: Input, Cached Input, Output: GLM-5.2"],
    [["zai:glm-5.1"], usd(1.4, 4.4, 0.26), "Models: Input, Cached Input, Output: GLM-5.1"],
    [["zai:glm-5"], usd(1, 3.2, 0.2), "Models: Input, Cached Input, Output: GLM-5"],
    [["zai:glm-4.7"], usd(0.6, 2.2, 0.11), "Models: Input, Cached Input, Output: GLM-4.7"],
    [["zai:glm-4.6"], usd(0.6, 2.2, 0.11), "Models: Input, Cached Input, Output: GLM-4.6"],
    [["zai:glm-4.5"], usd(0.6, 2.2, 0.11), "Models: Input, Cached Input, Output: GLM-4.5"],
    [["zai:glm-4.5-air"], usd(0.2, 1.1, 0.03), "Models: Input, Cached Input, Output: GLM-4.5-Air"],
  ]),
  ...listed("Doubleword", "https://docs.doubleword.ai/inference-api/models.md", "2026-12-23", [
    [
      ["doubleword:deepseek-ai/DeepSeek-V4-Flash-0731"],
      usd(0.09, 0.18, 0.02),
      "Model Catalog: Realtime: DeepSeek V4 Flash 0731",
    ],
  ]),
  ...listed("Together AI", "https://docs.together.ai/docs/serverless/models.md", "2026-12-23", [
    [
      ["together:zai-org/GLM-5.3-Flash"],
      usd(0.15, 0.5, 0.03),
      "Chat models: Input, Cached input, Output: zai-org/GLM-5.3-Flash",
    ],
    [
      ["together:deepseek-ai/DeepSeek-V4.1-Flash-1214"],
      usd(0.24, 0.96, 0.0048),
      "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1214",
    ],
    [
      ["together:deepseek-ai/DeepSeek-V4.1-Flash-1214-fast"],
      usd(0.48, 1.92, 0.0096),
      "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1214-fast",
    ],
    [
      ["together:deepseek-ai/DeepSeek-V4.1-Flash-1214-spot"],
      usd(0.06, 0.24),
      "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1214-spot",
    ],
    [
      ["together:deepseek-ai/DeepSeek-V4.1-Flash-1017"],
      usd(0.3, 1.2, 0.006),
      "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1017",
    ],
    [
      ["together:deepseek-ai/DeepSeek-V4.1-Flash-1017-fast"],
      usd(0.6, 2.4, 0.012),
      "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1017-fast",
    ],
    [
      ["together:deepseek-ai/DeepSeek-V4.1-Flash-1017-spot"],
      usd(0.2, 0.8, 0.004),
      "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1017-spot",
    ],
    [
      ["together:deepseek-ai/DeepSeek-V4.1-Flash"],
      usd(0.3, 1.2, 0.006),
      "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash",
    ],
    [
      ["together:stepfun-ai/Step-5"],
      usd(1, 2.7, 0.1),
      "Chat models: Input, Cached input, Output: stepfun-ai/Step-5",
    ],
    [
      ["together:thinkingmachines/Inkling-2-Small"],
      usd(0.3, 1, 0.03),
      "Chat models: Input, Cached input, Output: thinkingmachines/Inkling-2-Small",
    ],
    [
      ["together:ricursive-ai/Ripple-65B-Preview"],
      usd(0.2, 0.6, 0.02),
      "Chat models: Input, Cached input, Output: ricursive-ai/Ripple-65B-Preview",
    ],
    [
      ["together:tencent/Hy4"],
      usd(0.834, 2.501, 0.042),
      "Chat models: Input, Cached input, Output: tencent/Hy4",
    ],
    [
      ["together:moonshotai/Kimi-K3.1-Pro"],
      usd(2, 10, 0.2),
      "Chat models: Input, Cached input, Output: moonshotai/Kimi-K3.1-Pro",
    ],
    [
      ["together:MiniMaxAI/MiniMax-M3.1-Flash"],
      usd(0.15, 0.6, 0.015),
      "Chat models: Input, Cached input, Output: MiniMaxAI/MiniMax-M3.1-Flash",
    ],
  ]),
  ...listed("Fireworks AI", "https://docs.fireworks.ai/serverless/pricing.md", "2026-12-23", [
    [
      ["fireworks:accounts/fireworks/models/glm-5p3-flash"],
      usd(0.15, 0.5, 0.03),
      "Text and vision models, Standard: input / cached input / output: GLM 5.3 Flash",
    ],
    [
      ["fireworks:accounts/fireworks/models/deepseek-v4p1-flash-1214"],
      usd(0.15, 0.6, 0.003),
      "Text and vision models, Standard: input / cached input / output: DeepSeek V4.1 Flash 1214",
    ],
    [
      ["fireworks:accounts/fireworks/models/deepseek-v4p1-flash-1017"],
      usd(0.3, 1.2, 0.006),
      "Text and vision models, Standard: input / cached input / output: DeepSeek V4.1 Flash 1017",
    ],
    [
      ["fireworks:accounts/fireworks/models/kimi-k3p1-pro"],
      usd(2, 10, 0.2),
      "Text and vision models, Standard: input / cached input / output: Kimi K3.1 Pro",
    ],
    [
      ["fireworks:accounts/fireworks/models/kimi-k3"],
      usd(3, 15, 0.3),
      "Text and vision models, Standard: input / cached input / output: Kimi K3",
    ],
    [
      ["fireworks:accounts/fireworks/models/glm-5p3"],
      usd(1.4, 4.4, 0.26),
      "Text and vision models, Standard: input / cached input / output: GLM 5.3",
    ],
    [
      ["fireworks:accounts/fireworks/models/qwen4-max"],
      usd(1.5, 4.5, 0.075),
      "Text and vision models, Standard: input / cached input / output: Qwen 4 Max",
    ],
    [
      ["fireworks:accounts/fireworks/models/minimax-m3p1-flash"],
      usd(0.15, 0.6, 0.015),
      "Text and vision models, Standard: input / cached input / output: MiniMax M3.1 Flash",
    ],
  ]),
  ...listed("Cerebras", "https://inference-docs.cerebras.ai/models/openai-oss.md", "2026-12-23", [
    [
      ["cerebras:gpt-oss-120b"],
      usd(0.35, 0.75),
      "Pricing: per million input tokens, per million output tokens, for gpt-oss-120b",
    ],
  ]),
  ...listed(
    "Cerebras",
    "https://inference-docs.cerebras.ai/models/inkling-2-small.md",
    "2026-12-23",
    [
      [
        ["cerebras:inkling-2-small"],
        usd(0.19, 1.5),
        "Pricing: per million input tokens, per million output tokens, for inkling-2-small",
      ],
    ],
  ),
  ...listed("Cerebras", "https://inference-docs.cerebras.ai/models/qwen-3.8-27b.md", "2026-12-23", [
    [
      ["cerebras:qwen-3.8-27b"],
      usd(0.99, 1.49),
      "Pricing: per million input tokens, per million output tokens, for qwen-3.8-27b",
    ],
  ]),
  ...listed("Baseten", "https://www.baseten.co/pricing/", "2026-12-23", [
    [["baseten:openai/gpt-oss-120b"], usd(0.1, 0.5), "Model APIs: Input, Output: GPT OSS 120B"],
  ]),
  ...listed("Upstage", "https://console.upstage.ai/docs/models/solar-pro-4.md", "2026-12-23", [
    [
      ["upstage:solar-pro-4"],
      usd(0.3, 1.2, 0.06),
      "input, output, cached per 1M tokens: Solar Pro 4",
    ],
  ]),
  ...listed("SiliconFlow", "https://www.siliconflow.com/models/qwen2-5-7b-instruct", "2026-12-23", [
    [
      ["siliconflow:Qwen/Qwen2.5-7B-Instruct"],
      usd(0.05, 0.05),
      "Qwen/Qwen2.5-7B-Instruct: Input Price, Output Price",
    ],
  ]),
  ...listed("DeepInfra", "https://deepinfra.com/pricing", "2026-12-23", [
    [
      ["deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo"],
      usd(0.1, 0.32),
      "Token pricing: input tokens, output tokens, for Llama-3.3-70B-Instruct-Turbo",
    ],
  ]),
  ...listed("SambaNova", "https://cloud.sambanova.ai/plans/pricing", "2026-12-23", [
    [
      ["sambanova:MiniMax-M3.1-Flash"],
      usd(0.3, 1.2, 0.03),
      "Cached Input Tokens, Input, Output: MiniMax-M3.1-Flash",
    ],
    [
      ["sambanova:gpt-oss-120b"],
      usd(0.22, 0.59),
      "Cached Input Tokens, Input, Output: gpt-oss-120b",
    ],
    [
      ["sambanova:gemma-4-31B-it"],
      usd(0.38, 1.15),
      "Cached Input Tokens, Input, Output: gemma-4-31B-it",
    ],
    [["sambanova:GLM-5.3"], usd(2.8, 8.8, 0.14), "Cached Input Tokens, Input, Output: GLM-5.3"],
  ]),
  ...listed("AI/ML API", "https://aimlapi.com/ai-ml-api-pricing", "2026-12-23", [
    [
      ["aimlapi:google/gemma-3-4b-it"],
      usd(0.0529, 0.1058, 0.0423),
      "Input (cache), Output: Gemma 3 (4B)",
    ],
  ]),
  ...listed("Telnyx", "https://telnyx.com/pricing/inference-api", "2026-12-23", [
    [
      ["telnyx:zai-org/GLM-5.3-Flash"],
      usd(0.135, 0.45, 0.027),
      "Chat completions pricing, Default: Input, Cached Input, Output: GLM-5.3 Flash",
    ],
  ]),
  ...listed(
    "DigitalOcean",
    "https://docs.digitalocean.com/products/inference/details/pricing/index.html.md",
    "2026-12-23",
    [
      [
        ["digitalocean:openai-gpt-oss-120b"],
        usd(0.1, 0.7),
        "Standard, All prompts: Input, Output: gpt-oss-120b",
      ],
    ],
  ),
  ...listed("Poe", "https://api.poe.com/v1/models", "2026-12-23", [
    [
      ["poe:claude-sonnet-5.5"],
      usd(2.0202, 10.101, 0.202),
      "Model list, per token: prompt, completion, input_cache_read: claude-sonnet-5.5",
    ],
  ]),
  ...listed("OpenRouter", "https://openrouter.ai/openai/gpt-6.2-sol", "2026-12-23", [
    [
      ["openrouter:openai/gpt-6.2-sol"],
      usd(2, 10, 0.1, 2.5),
      "How much does GPT-6.2 Sol cost? (input, output, Cache Read, Cache Write; below 272,000 prompt tokens)",
      true,
    ],
  ]),
  ...listed("OpenRouter", "https://openrouter.ai/anthropic/claude-opus-5.6", "2026-12-23", [
    [
      ["openrouter:anthropic/claude-opus-5.6", "openrouter:anthropic/claude-opus-5-6"],
      usd(4, 20, 0.2, 5),
      "How much does Claude Opus 5.6 cost? (input, output, Cache Read, Cache Write)",
      true,
    ],
  ]),
  ...listed(
    "Anthropic",
    "https://platform.claude.com/docs/en/about-claude/pricing.md",
    "2026-12-23",
    [
      [
        ["anthropic:claude-sonnet-5-6", "claude:claude-sonnet-5-6"],
        usd(2, 10, 0.1, 2.5),
        "Model pricing: Base input tokens, 5m cache writes, Cache hits and refreshes, Output tokens: Claude Sonnet 5.6",
        true,
      ],
      [
        ["anthropic:claude-opus-4-7", "claude:claude-opus-4-7"],
        usd(5, 25, 0.5, 6.25),
        "Model pricing: Base input tokens, 5m cache writes, Cache hits and refreshes, Output tokens: Claude Opus 4.7",
        true,
      ],
      [
        ["anthropic:claude-haiku-5-5", "claude:claude-haiku-5-5"],
        usd(0.1, 0.5, 0.01, 0.125),
        "Model pricing: Base input tokens, 5m cache writes, Cache hits and refreshes, Output tokens: Claude Haiku 5.5 (for prompts up to 100,000 tokens)",
      ],
    ],
  ),
  ...listed("OpenAI", "https://developers.openai.com/api/docs/pricing.md", "2026-12-23", [
    [
      ["openai:gpt-5.5"],
      usd(5, 30, 0.5),
      "Standard pricing data, up to 272,000 input tokens: Short context input, output, cached input, 30m write: gpt-5.5",
    ],
    [
      ["openai:gpt-5.6-sol"],
      usd(5, 30, 0.5, 6.25),
      "Standard pricing data, up to 272,000 input tokens: Short context input, output, cached input, 30m write: gpt-5.6-sol",
    ],
    [
      ["openai:gpt-5.6-terra"],
      usd(2, 12, 0.2, 2.5),
      "Standard pricing data, up to 272,000 input tokens: Short context input, output, cached input, 30m write: gpt-5.6-terra",
    ],
    [
      ["openai:gpt-5.6-luna"],
      usd(0.2, 1.2, 0.02, 0.25),
      "Standard pricing data, up to 272,000 input tokens: Short context input, output, cached input, 30m write: gpt-5.6-luna",
    ],
  ]),
]);
/** The other rates of one model: for a long prompt, on a dearer service tier, and both. */
export interface ModelCallRates {
  readonly long?: OmegaModelPrice;
  /** The smallest prompt, in input tokens, that costs `long`. Unset: the first one above OpenAI's 272,000. */
  readonly longFrom?: number;
  readonly fast?: OmegaModelPrice;
  readonly fastLong?: OmegaModelPrice;
}
/**
 * The other rates the pages above print for those rows, by a row's first id. xAI charges the whole request more "once a
 * request's prompt reaches 200k tokens", Anthropic charges Claude Haiku 5.5 more for "prompts over 100,000 tokens", and
 * Telnyx's Priority tier costs ten times its default one for this model.
 */
export const PROVIDER_CALL_RATES: Readonly<Record<string, ModelCallRates>> = Object.freeze({
  "xai:grok-4.3": { longFrom: 200_000, long: usd(2.5, 5, 0.4) },
  "xai:grok-4.7": { longFrom: 200_000, long: usd(4, 12, 1) },
  "xai:grok-4.6": { longFrom: 200_000, long: usd(4, 12, 1) },
  "xai:grok-4.5": { longFrom: 200_000, long: usd(4, 12, 0.6) },
  "xai:grok-4.20-0309-reasoning": { longFrom: 200_000, long: usd(2.5, 5, 0.4) },
  "xai:grok-4.20-0309-non-reasoning": { longFrom: 200_000, long: usd(2.5, 5, 0.4) },
  "telnyx:zai-org/GLM-5.3-Flash": { fast: usd(1.35, 4.5, 0.27) },
  "openrouter:openai/gpt-6.2-sol": { longFrom: 272_000, long: usd(4, 15, 0.2, 5) },
  "anthropic:claude-haiku-5-5": { longFrom: 100_001, long: usd(0.5, 2.5, 0.05, 0.625) },
  "openai:gpt-5.5": { long: usd(10, 45, 1), fast: usd(12.5, 75, 1.25) },
  "openai:gpt-5.6-sol": {
    long: usd(10, 45, 1, 12.5),
    fast: usd(10, 60, 1, 12.5),
    fastLong: usd(20, 90, 2, 25),
  },
  "openai:gpt-5.6-terra": {
    long: usd(4, 18, 0.4, 5),
    fast: usd(4, 24, 0.4, 5),
    fastLong: usd(8, 36, 0.8, 10),
  },
  "openai:gpt-5.6-luna": {
    long: usd(0.4, 1.8, 0.04, 0.5),
    fast: usd(0.4, 2.4, 0.04, 0.5),
    fastLong: usd(0.8, 3.6, 0.08, 1),
  },
});
