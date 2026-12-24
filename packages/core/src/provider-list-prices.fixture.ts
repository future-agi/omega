/**
 * The pinned pages of `provider-list-prices.ts`, in the form `model-list-prices.fixture.ts` describes: each page's address,
 * the time it was read signed out, the SHA-256 of the bytes received, and each row's own text. A backslash a Markdown page
 * puts before `$` is dropped. Not shipped (the build excludes `*.fixture.ts`).
 */
import type { VendorPricePageSnapshot } from "./model-list-prices.fixture.js";
export const PROVIDER_PRICE_PAGES: readonly VendorPricePageSnapshot[] = [
  {
    vendor: "Groq",
    url: "https://console.groq.com/docs/model/openai/gpt-oss-120b.md",
    accessedAt: "2026-12-23T16:15:31Z",
    sha256: "8510c9d59cf408b2413bea882391c7c144db11238b347ff0dcea66c288884b09",
    header: "PRICING",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "^Input \\| \\$([0-9.]+)" },
      outputPerMillionUsd: { line: 0, pattern: "(?:^|\\| )Output \\| \\$([0-9.]+)" },
      cacheReadPerMillionUsd: { line: 0, pattern: "Cached Input \\| \\$([0-9.]+)" },
    },
    rows: [
      {
        row: "PRICING: Input, Cached Input, Output: openai/gpt-oss-120b",
        quote: [
          "Input | $0.33 | 3.0M / $1 | Cached Input | $0.17 | 5.9M / $1 | Output | $0.71 | 1.4M / $1",
        ],
        ids: ["groq:openai/gpt-oss-120b"],
        inputPerMillionUsd: 0.33,
        outputPerMillionUsd: 0.71,
        cacheReadPerMillionUsd: 0.17,
      },
    ],
  },
  {
    vendor: "Groq",
    url: "https://console.groq.com/docs/model/openai/gpt-oss-20b.md",
    accessedAt: "2026-12-23T16:22:27Z",
    sha256: "78521db0c11bfbd5fb25d68c9fa61e30d60b42cec951cded28486f1ecac4ec2d",
    header: "PRICING",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "^Input \\| \\$([0-9.]+)" },
      outputPerMillionUsd: { line: 0, pattern: "(?:^|\\| )Output \\| \\$([0-9.]+)" },
      cacheReadPerMillionUsd: { line: 0, pattern: "Cached Input \\| \\$([0-9.]+)" },
    },
    rows: [
      {
        row: "PRICING: Input, Cached Input, Output: openai/gpt-oss-20b",
        quote: [
          "Input | $0.17 | 5.9M / $1 | Cached Input | $0.09 | 11M / $1 | Output | $0.36 | 2.8M / $1",
        ],
        ids: ["groq:openai/gpt-oss-20b"],
        inputPerMillionUsd: 0.17,
        outputPerMillionUsd: 0.36,
        cacheReadPerMillionUsd: 0.09,
      },
    ],
  },
  {
    vendor: "Groq",
    url: "https://console.groq.com/docs/model/openai/gpt-oss-safeguard-20b.md",
    accessedAt: "2026-12-23T16:22:27Z",
    sha256: "af0f3315c50111da0b0556c151deda2b4010e467bc93a31397e2aff73a9c620d",
    header: "PRICING",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "^Input \\| \\$([0-9.]+)" },
      outputPerMillionUsd: { line: 0, pattern: "(?:^|\\| )Output \\| \\$([0-9.]+)" },
      cacheReadPerMillionUsd: { line: 0, pattern: "Cached Input \\| \\$([0-9.]+)" },
    },
    rows: [
      {
        row: "PRICING: Input, Cached Input, Output: openai/gpt-oss-safeguard-20b",
        quote: [
          "Input | $0.17 | 5.9M / $1 | Cached Input | $0.09 | 11M / $1 | Output | $0.36 | 2.8M / $1",
        ],
        ids: ["groq:openai/gpt-oss-safeguard-20b"],
        inputPerMillionUsd: 0.17,
        outputPerMillionUsd: 0.36,
        cacheReadPerMillionUsd: 0.09,
      },
    ],
  },
  {
    vendor: "Groq",
    url: "https://console.groq.com/docs/model/qwen/qwen3.8-27b.md",
    accessedAt: "2026-12-23T16:22:27Z",
    sha256: "f79025e72579d17f9414b4ea246413e1766b348e34168b40bcb3b195cb232118",
    header: "PRICING",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "^Input \\| \\$([0-9.]+)" },
      outputPerMillionUsd: { line: 0, pattern: "(?:^|\\| )Output \\| \\$([0-9.]+)" },
    },
    rows: [
      {
        row: "PRICING: Input, Output: qwen/qwen3.8-27b",
        quote: ["Input | $0.80 | 1.3M / $1 | Output | $4.00 | 250,000 / $1"],
        ids: ["groq:qwen/qwen3.8-27b"],
        inputPerMillionUsd: 0.8,
        outputPerMillionUsd: 4,
      },
    ],
  },
  {
    vendor: "xAI",
    url: "https://docs.grok.com/developers/models.md",
    accessedAt: "2026-12-23T16:09:26Z",
    sha256: "257db3a3d0de497652903de835b580a1c2edfdb8cac09001761b0a656a92db6c",
    header:
      "Text API Pricing | Model | Context | Input / 1M tokens | Cached input / 1M tokens | Output / 1M tokens",
    columns: [
      "Model",
      "Context",
      "Input / 1M tokens",
      "Cached input / 1M tokens",
      "Output / 1M tokens",
    ],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Input / 1M tokens" },
      cacheReadPerMillionUsd: { line: 0, column: "Cached input / 1M tokens" },
      outputPerMillionUsd: { line: 0, column: "Output / 1M tokens" },
    },
    rows: [
      {
        row: "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.3",
        quote: ["| grok-4.3 (< 200k prompt tokens) | 1M | $1.25 | $0.20 | $2.50 |"],
        ids: ["xai:grok-4.3"],
        inputPerMillionUsd: 1.25,
        outputPerMillionUsd: 2.5,
        cacheReadPerMillionUsd: 0.2,
      },
      {
        row: "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.7",
        quote: ["| grok-4.7 (< 200k prompt tokens) | 500k | $2.00 | $0.50 | $6.00 |"],
        ids: ["xai:grok-4.7"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 6,
        cacheReadPerMillionUsd: 0.5,
      },
      {
        row: "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.6",
        quote: ["| grok-4.6 (< 200k prompt tokens) | 500k | $2.00 | $0.50 | $6.00 |"],
        ids: ["xai:grok-4.6"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 6,
        cacheReadPerMillionUsd: 0.5,
      },
      {
        row: "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.5",
        quote: ["| grok-4.5 (< 200k prompt tokens) | 500k | $2.00 | $0.30 | $6.00 |"],
        ids: ["xai:grok-4.5"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 6,
        cacheReadPerMillionUsd: 0.3,
      },
      {
        row: "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.20-0309-reasoning",
        quote: ["| grok-4.20-0309-reasoning (< 200k prompt tokens) | 1M | $1.25 | $0.20 | $2.50 |"],
        ids: ["xai:grok-4.20-0309-reasoning"],
        inputPerMillionUsd: 1.25,
        outputPerMillionUsd: 2.5,
        cacheReadPerMillionUsd: 0.2,
      },
      {
        row: "Text API Pricing, < 200k prompt tokens: Input, Cached input, Output: grok-4.20-0309-non-reasoning",
        quote: [
          "| grok-4.20-0309-non-reasoning (< 200k prompt tokens) | 1M | $1.25 | $0.20 | $2.50 |",
        ],
        ids: ["xai:grok-4.20-0309-non-reasoning"],
        inputPerMillionUsd: 1.25,
        outputPerMillionUsd: 2.5,
        cacheReadPerMillionUsd: 0.2,
      },
    ],
  },
  {
    vendor: "Mistral AI",
    url: "https://docs.mistral.ai/models/mistral-large-4-0.md",
    accessedAt: "2026-12-23T16:22:27Z",
    sha256: "78beecdef53cecd33075a873f609fcf996263aa1af9478c809dfb64c553dbd51",
    header: "Pricing | Type | USD | EUR | Unit",
    columns: ["Type", "USD", "EUR", "Unit"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "USD" },
      outputPerMillionUsd: { line: 2, column: "USD" },
      cacheReadPerMillionUsd: { line: 1, column: "USD" },
    },
    rows: [
      {
        row: "Pricing: Input, Cached input, Output: Mistral Large 4 (what mistral-large-latest names on that day)",
        quote: [
          "| Input | $0.7 | 0.595€ | /M Tokens |",
          "| Cached input | $0.07 | 0.0595€ | /M Tokens |",
          "| Output | $2.1 | 1.785€ | /M Tokens |",
        ],
        ids: ["mistral:mistral-large-latest", "mistral:mistral-large-4"],
        idSource: {
          url: "https://docs.mistral.ai/models/mistral-large-4-0.md",
          quote:
            "- **API model IDs:** `mistral-large-4`, `mistral-large-4-0`, `mistral-large-latest`",
        },
        inputPerMillionUsd: 0.7,
        outputPerMillionUsd: 2.1,
        cacheReadPerMillionUsd: 0.07,
      },
    ],
  },
  {
    vendor: "Mistral AI",
    url: "https://docs.mistral.ai/models/mistral-small-4-0-26-03.md",
    accessedAt: "2026-12-23T16:22:27Z",
    sha256: "495a49da8d29e78671a95085e32a9677611a88738ab4ee21144c18d770874dd0",
    header: "Pricing | Type | USD | EUR | Unit",
    columns: ["Type", "USD", "EUR", "Unit"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "USD" },
      outputPerMillionUsd: { line: 1, column: "USD" },
    },
    rows: [
      {
        row: "Pricing: Input, Output: Mistral Small 4 (what mistral-small-latest names on that day)",
        quote: ["| Input | $0.15 | 0.1275€ | /M Tokens |", "| Output | $0.6 | 0.51€ | /M Tokens |"],
        ids: ["mistral:mistral-small-latest", "mistral:mistral-small-2603"],
        idSource: {
          url: "https://docs.mistral.ai/models/mistral-small-4-0-26-03.md",
          quote: "- **API model IDs:** `mistral-small-2603`, `mistral-small-latest`",
        },
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.6,
      },
    ],
  },
  {
    vendor: "Mistral AI",
    url: "https://docs.mistral.ai/models/mistral-5-flash.md",
    accessedAt: "2026-12-23T16:22:27Z",
    sha256: "da3ca93ca7582eec2637bed4d426fa10a451c3259b3649d7334ed0043b45ef27",
    header: "Pricing | Type | USD | EUR | Unit",
    columns: ["Type", "USD", "EUR", "Unit"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "USD" },
      outputPerMillionUsd: { line: 2, column: "USD" },
      cacheReadPerMillionUsd: { line: 1, column: "USD" },
    },
    rows: [
      {
        row: "Pricing: Input, Cached input, Output: Mistral 5 Flash",
        quote: [
          "| Input | $0.21 | 0.1785€ | /M Tokens |",
          "| Cached input | $0.025 | 0.0213€ | /M Tokens |",
          "| Output | $0.6 | 0.51€ | /M Tokens |",
        ],
        ids: ["mistral:mistral-5-flash"],
        idSource: {
          url: "https://docs.mistral.ai/models/mistral-5-flash.md",
          quote: "- **API model IDs:** `mistral-5-flash`, `mistral-5-0-flash`",
        },
        inputPerMillionUsd: 0.21,
        outputPerMillionUsd: 0.6,
        cacheReadPerMillionUsd: 0.025,
      },
    ],
  },
  {
    vendor: "Mistral AI",
    url: "https://docs.mistral.ai/models/mistral-5-nano.md",
    accessedAt: "2026-12-23T16:22:27Z",
    sha256: "457a8b0cd9dd8fc6dc2676e59b2bf399f0379a69781fd34638d3af91faeb4f3f",
    header: "Pricing | Type | USD | EUR | Unit",
    columns: ["Type", "USD", "EUR", "Unit"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "USD" },
      outputPerMillionUsd: { line: 2, column: "USD" },
      cacheReadPerMillionUsd: { line: 1, column: "USD" },
    },
    rows: [
      {
        row: "Pricing: Input, Cached input, Output: Mistral 5 Nano",
        quote: [
          "| Input | $0.105 | 0.0892€ | /M Tokens |",
          "| Cached input | $0.0125 | 0.0106€ | /M Tokens |",
          "| Output | $0.3 | 0.255€ | /M Tokens |",
        ],
        ids: ["mistral:mistral-5-nano"],
        idSource: {
          url: "https://docs.mistral.ai/models/mistral-5-nano.md",
          quote: "- **API model IDs:** `mistral-5-nano`, `mistral-5-0-nano`",
        },
        inputPerMillionUsd: 0.105,
        outputPerMillionUsd: 0.3,
        cacheReadPerMillionUsd: 0.0125,
      },
    ],
  },
  {
    vendor: "Mistral AI",
    url: "https://docs.mistral.ai/models/zai-glm-5-4.md",
    accessedAt: "2026-12-23T16:22:27Z",
    sha256: "f47c10aaa8ae2901301ba61cfd13aaaf83e6249b26366f23e0184e890d53c148",
    header: "Pricing | Type | USD | EUR | Unit",
    columns: ["Type", "USD", "EUR", "Unit"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "USD" },
      outputPerMillionUsd: { line: 2, column: "USD" },
      cacheReadPerMillionUsd: { line: 1, column: "USD" },
    },
    rows: [
      {
        row: "Pricing: Input, Cached input, Output: GLM-5.4",
        quote: [
          "| Input | $1.4 | 1.19€ | /M Tokens |",
          "| Cached | $0.18 | 0.153€ | /M Tokens |",
          "| Output | $4.4 | 3.74€ | /M Tokens |",
        ],
        ids: ["mistral:zai-glm-5-4"],
        idSource: {
          url: "https://docs.mistral.ai/models/zai-glm-5-4.md",
          quote: "- **API model IDs:** `zai-glm-5-4`",
        },
        inputPerMillionUsd: 1.4,
        outputPerMillionUsd: 4.4,
        cacheReadPerMillionUsd: 0.18,
      },
    ],
  },
  {
    vendor: "Mistral AI",
    url: "https://docs.mistral.ai/models/zai-glm-5-3.md",
    accessedAt: "2026-12-23T16:22:28Z",
    sha256: "073f260e0a26d1361993842a482b74caa420bcd58aebbf2e13ba2c6e590b8213",
    header: "Pricing | Type | USD | EUR | Unit",
    columns: ["Type", "USD", "EUR", "Unit"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "USD" },
      outputPerMillionUsd: { line: 2, column: "USD" },
      cacheReadPerMillionUsd: { line: 1, column: "USD" },
    },
    rows: [
      {
        row: "Pricing: Input, Cached input, Output: GLM 5.3",
        quote: [
          "| Input | $1.4 | 1.19€ | /M Tokens |",
          "| Cached input | $0.14 | 0.119€ | /M Tokens |",
          "| Output | $4.4 | 3.74€ | /M Tokens |",
        ],
        ids: ["mistral:zai-glm-5-3"],
        idSource: {
          url: "https://docs.mistral.ai/models/zai-glm-5-3.md",
          quote: "- **API model IDs:** `zai-glm-5-3`, `zai-glm-5`, `zai-glm-latest`",
        },
        inputPerMillionUsd: 1.4,
        outputPerMillionUsd: 4.4,
        cacheReadPerMillionUsd: 0.14,
      },
    ],
  },
  {
    vendor: "Mistral AI",
    url: "https://docs.mistral.ai/models/zai-glm-5-3-flash.md",
    accessedAt: "2026-12-23T16:22:28Z",
    sha256: "7556a5c02f1a786bf78f66d26f3b0cd8a7583bec41fa5b596f41fcf7b98772c4",
    header: "Pricing | Type | USD | EUR | Unit",
    columns: ["Type", "USD", "EUR", "Unit"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "USD" },
      outputPerMillionUsd: { line: 2, column: "USD" },
      cacheReadPerMillionUsd: { line: 1, column: "USD" },
    },
    rows: [
      {
        row: "Pricing: Input, Cached input, Output: GLM 5.3 Flash",
        quote: [
          "| Input | $0.15 | 0.1275€ | /M Tokens |",
          "| Cached input | $0.03 | 0.0255€ | /M Tokens |",
          "| Output | $0.5 | 0.425€ | /M Tokens |",
        ],
        ids: ["mistral:zai-glm-5-3-flash"],
        idSource: {
          url: "https://docs.mistral.ai/models/zai-glm-5-3-flash.md",
          quote: "- **API model IDs:** `zai-glm-5-3-flash`",
        },
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.5,
        cacheReadPerMillionUsd: 0.03,
      },
    ],
  },
  {
    vendor: "Mistral AI",
    url: "https://docs.mistral.ai/models/deepseek-v4-flash-1017.md",
    accessedAt: "2026-12-23T16:22:28Z",
    sha256: "d8dab36998a02baca9087e5109392dff768dfc51aadfee1ecd68a4bc14ffd609",
    header: "Pricing | Type | USD | EUR | Unit",
    columns: ["Type", "USD", "EUR", "Unit"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "USD" },
      outputPerMillionUsd: { line: 2, column: "USD" },
      cacheReadPerMillionUsd: { line: 1, column: "USD" },
    },
    rows: [
      {
        row: "Pricing: Input, Cached input, Output: DeepSeek V4.1 Flash 1017",
        quote: [
          "| Input | $0.3 | 0.255€ | /M Tokens |",
          "| Cached input | $0.007 | 0.006€ | /M Tokens |",
          "| Output | $1.2 | 1.02€ | /M Tokens |",
        ],
        ids: ["mistral:deepseek-v4-1-flash-1017"],
        idSource: {
          url: "https://docs.mistral.ai/models/deepseek-v4-flash-1017.md",
          quote: "- **API model IDs:** `deepseek-v4-1-flash-1017`",
        },
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 1.2,
        cacheReadPerMillionUsd: 0.007,
      },
    ],
  },
  {
    vendor: "Alibaba Cloud",
    // The table is HTML, one cell per line; a row quotes its cells joined with ` | `. The page says a cache hit costs less, and prints no such price: a cached token counts at the input rate.
    url: "https://www.alibabacloud.com/help/en/model-studio/model-pricing.md",
    accessedAt: "2026-12-23T16:16:37Z",
    sha256: "8fc82d773dd51185948a82e49397648ff3c3f2010e896210b24458015c2c9b35",
    header:
      "Model ID | Service Deployment Scope | Mode | Number of input tokens per request | Input unit price (per million tokens) | Output unit price (per million tokens) | Free quota",
    columns: [
      "Model ID",
      "Service Deployment Scope",
      "Mode",
      "Number of input tokens per request",
      "Input unit price (per million tokens)",
      "Output unit price (per million tokens)",
      "Free quota",
    ],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Input unit price (per million tokens)" },
      outputPerMillionUsd: { line: 0, column: "Output unit price (per million tokens)" },
    },
    rows: [
      {
        row: "Singapore, International: Input unit price, Output unit price: qwen4-max",
        quote: [
          "qwen4-max > [Context cache](/help/en/model-studio/context-cache) enjoys discounts | International | Non-thinking and thinking modes | 0<Token≤1M | $1.5 | $4.5 | 1 million tokens",
        ],
        ids: ["qwen:qwen4-max"],
        inputPerMillionUsd: 1.5,
        outputPerMillionUsd: 4.5,
      },
      {
        row: "Singapore, International: Input unit price, Output unit price: qwen-max",
        quote: [
          "qwen-max > [Batch calls](/help/en/model-studio/batch-interfaces-compatible-with-openai) at half price | International | Non-thinking mode only | No tiered pricing | $1.6 | $6.4 | None",
        ],
        ids: ["qwen:qwen-max"],
        inputPerMillionUsd: 1.6,
        outputPerMillionUsd: 6.4,
      },
      {
        row: "Singapore, International: Input unit price, Output unit price: qwen3.8-max",
        quote: [
          "qwen3.8-max > [Context cache](/help/en/model-studio/context-cache) enjoys discounts | International | Non-thinking and thinking modes | 0<Token≤1M | $2 | $6 | 1 million tokens",
        ],
        ids: ["qwen:qwen3.8-max"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 6,
      },
      {
        row: "Singapore, International: Input unit price, Output unit price: qwen3.8-flash",
        quote: [
          "qwen3.8-flash > [Context cache](/help/en/model-studio/context-cache) enjoys discounts | International | Non-thinking and thinking modes | 0<Token≤1M | $0.15 | $0.47 | 1 million tokens",
        ],
        ids: ["qwen:qwen3.8-flash"],
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.47,
      },
    ],
  },
  {
    vendor: "Moonshot AI",
    // The table is data inside the page; a row quotes its cells joined with ` | `. A 1-hour write costs twice the input price, as Omega counts it.
    url: "https://platform.kimi.ai/docs/pricing/chat",
    accessedAt: "2026-12-23T16:09:27Z",
    sha256: "c8314a8b4a12c6e34885ba92e33136703bd4121d8e8db8fa59ea23331e97ef57",
    header: "Model | Input | Output | Cached Input | 5m writes | 1h writes",
    columns: ["Model", "Input", "Output", "Cached Input", "5m writes", "1h writes"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Input" },
      outputPerMillionUsd: { line: 0, column: "Output" },
      cacheReadPerMillionUsd: { line: 0, column: "Cached Input" },
      cacheWritePerMillionUsd: { line: 0, column: "5m writes" },
    },
    rows: [
      {
        row: "K3 Series Models: Input, Output, Cached Input, 5m writes: kimi-k3.1-pro",
        quote: [
          "kimi-k3.1-pro | $2.00 / MTok | $10.00 / MTok | $0.20 / MTok | $2.00 / MTok | $4.00 / MTok",
        ],
        ids: ["moonshot:kimi-k3.1-pro"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 10,
        cacheReadPerMillionUsd: 0.2,
        cacheWritePerMillionUsd: 2,
      },
      {
        row: "K3 Series Models: Input, Output, Cached Input, 5m writes: kimi-k3.1-pro-highspeed",
        quote: [
          "kimi-k3.1-pro-highspeed | $4.00 / MTok | $20.00 / MTok | $0.20 / MTok | $4.00 / MTok | $8.00 / MTok",
        ],
        ids: ["moonshot:kimi-k3.1-pro-highspeed"],
        inputPerMillionUsd: 4,
        outputPerMillionUsd: 20,
        cacheReadPerMillionUsd: 0.2,
        cacheWritePerMillionUsd: 4,
      },
      {
        row: "K3 Series Models: Input, Output, Cached Input, 5m writes: kimi-k3",
        quote: [
          "kimi-k3 | $3.00 / MTok | $15.00 / MTok | $0.30 / MTok | $3.00 / MTok | $6.00 / MTok",
        ],
        ids: ["moonshot:kimi-k3"],
        inputPerMillionUsd: 3,
        outputPerMillionUsd: 15,
        cacheReadPerMillionUsd: 0.3,
        cacheWritePerMillionUsd: 3,
      },
    ],
  },
  {
    vendor: "Z.AI",
    url: "https://docs.z.ai/guides/overview/pricing.md",
    accessedAt: "2026-12-23T16:09:27Z",
    sha256: "0ccdc6c751c893488104cfff4575add3a5ddd8f2235479789e1d1487497420fd",
    header:
      "Models, prices per 1M tokens | Model | Input | Cached Input | Cached Input Storage | Output",
    columns: ["Model", "Input", "Cached Input", "Cached Input Storage", "Output"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Input" },
      cacheReadPerMillionUsd: { line: 0, column: "Cached Input" },
      outputPerMillionUsd: { line: 0, column: "Output" },
    },
    rows: [
      {
        row: "Models: Input, Cached Input, Output: GLM-5.3-FlashX",
        quote: ["| GLM-5.3-FlashX | $0.37 | $0.075 | Limited-time Free | $1.25 |"],
        ids: ["zai:glm-5.3-flashx"],
        inputPerMillionUsd: 0.37,
        outputPerMillionUsd: 1.25,
        cacheReadPerMillionUsd: 0.075,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-5.4",
        quote: ["| GLM-5.4 | $1.4 | $0.26 | Limited-time Free | $4.4 |"],
        ids: ["zai:glm-5.4"],
        inputPerMillionUsd: 1.4,
        outputPerMillionUsd: 4.4,
        cacheReadPerMillionUsd: 0.26,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-5.3-FlashX-Legal",
        quote: ["| GLM-5.3-FlashX-Legal | $0.37 | $0.075 | Limited-time Free | $1.25 |"],
        ids: ["zai:glm-5.3-flashx-legal"],
        inputPerMillionUsd: 0.37,
        outputPerMillionUsd: 1.25,
        cacheReadPerMillionUsd: 0.075,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-5.3-Flash",
        quote: ["| GLM-5.3-Flash | $0.15 | $0.03 | Limited-time Free | $0.50 |"],
        ids: ["zai:glm-5.3-flash"],
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.5,
        cacheReadPerMillionUsd: 0.03,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-5.3",
        quote: ["| GLM-5.3 | $1.4 | $0.26 | Limited-time Free | $4.4 |"],
        ids: ["zai:glm-5.3"],
        inputPerMillionUsd: 1.4,
        outputPerMillionUsd: 4.4,
        cacheReadPerMillionUsd: 0.26,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-5.2",
        quote: ["| GLM-5.2 | $1.4 | $0.26 | Limited-time Free | $4.4 |"],
        ids: ["zai:glm-5.2"],
        inputPerMillionUsd: 1.4,
        outputPerMillionUsd: 4.4,
        cacheReadPerMillionUsd: 0.26,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-5.1",
        quote: ["| GLM-5.1 | $1.4 | $0.26 | Limited-time Free | $4.4 |"],
        ids: ["zai:glm-5.1"],
        inputPerMillionUsd: 1.4,
        outputPerMillionUsd: 4.4,
        cacheReadPerMillionUsd: 0.26,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-5",
        quote: ["| GLM-5 | $1 | $0.2 | Limited-time Free | $3.2 |"],
        ids: ["zai:glm-5"],
        inputPerMillionUsd: 1,
        outputPerMillionUsd: 3.2,
        cacheReadPerMillionUsd: 0.2,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-4.7",
        quote: ["| GLM-4.7 | $0.6 | $0.11 | Limited-time Free | $2.2 |"],
        ids: ["zai:glm-4.7"],
        inputPerMillionUsd: 0.6,
        outputPerMillionUsd: 2.2,
        cacheReadPerMillionUsd: 0.11,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-4.6",
        quote: ["| GLM-4.6 | $0.6 | $0.11 | Limited-time Free | $2.2 |"],
        ids: ["zai:glm-4.6"],
        inputPerMillionUsd: 0.6,
        outputPerMillionUsd: 2.2,
        cacheReadPerMillionUsd: 0.11,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-4.5",
        quote: ["| GLM-4.5 | $0.6 | $0.11 | Limited-time Free | $2.2 |"],
        ids: ["zai:glm-4.5"],
        inputPerMillionUsd: 0.6,
        outputPerMillionUsd: 2.2,
        cacheReadPerMillionUsd: 0.11,
      },
      {
        row: "Models: Input, Cached Input, Output: GLM-4.5-Air",
        quote: ["| GLM-4.5-Air | $0.2 | $0.03 | Limited-time Free | $1.1 |"],
        ids: ["zai:glm-4.5-air"],
        inputPerMillionUsd: 0.2,
        outputPerMillionUsd: 1.1,
        cacheReadPerMillionUsd: 0.03,
      },
    ],
  },
  {
    vendor: "Doubleword",
    url: "https://docs.doubleword.ai/inference-api/models.md",
    accessedAt: "2026-12-23T19:26:25Z",
    sha256: "7175ce182a6c403fb454de24816afce98f0ac242dca960de7e3711d139eedf76",
    header: "Model Catalog | Model | Realtime | Async | Batch (24h)",
    columns: ["Model", "Realtime", "Async", "Batch (24h)"],
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "^\\| [^|]+\\| \\$([0-9.]+) /" },
      cacheReadPerMillionUsd: { line: 0, pattern: "^\\| [^|]+\\| \\$[0-9.]+ / \\$([0-9.]+) /" },
      outputPerMillionUsd: {
        line: 0,
        pattern: "^\\| [^|]+\\| \\$[0-9.]+ / \\$[0-9.]+ / \\$([0-9.]+)",
      },
    },
    rows: [
      {
        row: "Model Catalog: Realtime: DeepSeek V4 Flash 0731",
        quote: [
          "| [DeepSeek V4 Flash 0731](/inference-api/models/deepseek-ai-deepseek-v4-flash-0731) | $0.09 / $0.02 / $0.18 | $0.07 / $0.01 / $0.14 | $0.05 / $0.01 / $0.09 |",
        ],
        ids: ["doubleword:deepseek-ai/DeepSeek-V4-Flash-0731"],
        inputPerMillionUsd: 0.09,
        outputPerMillionUsd: 0.18,
        cacheReadPerMillionUsd: 0.02,
      },
    ],
  },
  {
    vendor: "Together AI",
    url: "https://docs.together.ai/docs/serverless/models.md",
    accessedAt: "2026-12-23T16:09:27Z",
    sha256: "f5491f9ca798638f85c1af645ee227ceb98b669a866cbc882c24f19b4ed69e4d",
    header:
      "Chat models | Organization | Model name | API model string | Context length | Input pricing (per 1M tokens) | Cached input pricing (per 1M tokens) | Output pricing (per 1M tokens) | Quantization | Function calling | Structured outputs",
    columns: [
      "Organization",
      "Model name",
      "API model string",
      "Context length",
      "Input pricing (per 1M tokens)",
      "Cached input pricing (per 1M tokens)",
      "Output pricing (per 1M tokens)",
      "Quantization",
      "Function calling",
      "Structured outputs",
    ],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Input pricing (per 1M tokens)" },
      cacheReadPerMillionUsd: { line: 0, column: "Cached input pricing (per 1M tokens)" },
      outputPerMillionUsd: { line: 0, column: "Output pricing (per 1M tokens)" },
    },
    rows: [
      {
        row: "Chat models: Input, Cached input, Output: zai-org/GLM-5.3-Flash",
        quote: [
          "| Z.ai | GLM-5.3 Flash | zai-org/GLM-5.3-Flash | 1048575 | $0.15 | $0.03 | $0.50 | FP4 | Yes | Yes |",
        ],
        ids: ["together:zai-org/GLM-5.3-Flash"],
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.5,
        cacheReadPerMillionUsd: 0.03,
      },
      {
        row: "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1214",
        quote: [
          "| DeepSeek | DeepSeek V4.1 Flash 1214 | deepseek-ai/DeepSeek-V4.1-Flash-1214 | 1000000 | $0.24 | $0.0048 | $0.96 | FP4 | Yes | Yes |",
        ],
        ids: ["together:deepseek-ai/DeepSeek-V4.1-Flash-1214"],
        inputPerMillionUsd: 0.24,
        outputPerMillionUsd: 0.96,
        cacheReadPerMillionUsd: 0.0048,
      },
      {
        row: "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1214-fast",
        quote: [
          "| DeepSeek | DeepSeek V4.1 Flash 1214 Fast | deepseek-ai/DeepSeek-V4.1-Flash-1214-fast | 1000000 | $0.48 | $0.0096 | $1.92 | NVFP4 | Yes | Yes |",
        ],
        ids: ["together:deepseek-ai/DeepSeek-V4.1-Flash-1214-fast"],
        inputPerMillionUsd: 0.48,
        outputPerMillionUsd: 1.92,
        cacheReadPerMillionUsd: 0.0096,
      },
      {
        row: "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1214-spot",
        quote: [
          "| DeepSeek | DeepSeek V4.1 Flash 1214 Spot | deepseek-ai/DeepSeek-V4.1-Flash-1214-spot | 1048576 | $0.06 | - | $0.24 | - | - | - |",
        ],
        ids: ["together:deepseek-ai/DeepSeek-V4.1-Flash-1214-spot"],
        inputPerMillionUsd: 0.06,
        outputPerMillionUsd: 0.24,
      },
      {
        row: "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1017",
        quote: [
          "| DeepSeek | DeepSeek V4.1 Flash 1017 | deepseek-ai/DeepSeek-V4.1-Flash-1017 | 1000000 | $0.30 | $0.006 | $1.20 | FP8 | Yes | Yes |",
        ],
        ids: ["together:deepseek-ai/DeepSeek-V4.1-Flash-1017"],
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 1.2,
        cacheReadPerMillionUsd: 0.006,
      },
      {
        row: "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1017-fast",
        quote: [
          "| DeepSeek | DeepSeek V4.1 Flash 1017 Fast | deepseek-ai/DeepSeek-V4.1-Flash-1017-fast | 1000000 | $0.60 | $0.012 | $2.40 | FP8 | Yes | Yes |",
        ],
        ids: ["together:deepseek-ai/DeepSeek-V4.1-Flash-1017-fast"],
        inputPerMillionUsd: 0.6,
        outputPerMillionUsd: 2.4,
        cacheReadPerMillionUsd: 0.012,
      },
      {
        row: "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash-1017-spot",
        quote: [
          "| DeepSeek | DeepSeek V4.1 Flash 1017 Spot | deepseek-ai/DeepSeek-V4.1-Flash-1017-spot | 1000000 | $0.20 | $0.004 | $0.80 | NVFP4 | Yes | Yes |",
        ],
        ids: ["together:deepseek-ai/DeepSeek-V4.1-Flash-1017-spot"],
        inputPerMillionUsd: 0.2,
        outputPerMillionUsd: 0.8,
        cacheReadPerMillionUsd: 0.004,
      },
      {
        row: "Chat models: Input, Cached input, Output: deepseek-ai/DeepSeek-V4.1-Flash",
        quote: [
          "| DeepSeek | DeepSeek V4.1 Flash | deepseek-ai/DeepSeek-V4.1-Flash | 1000000 | $0.30 | $0.006 | $1.20 | FP8 | Yes | Yes |",
        ],
        ids: ["together:deepseek-ai/DeepSeek-V4.1-Flash"],
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 1.2,
        cacheReadPerMillionUsd: 0.006,
      },
      {
        row: "Chat models: Input, Cached input, Output: stepfun-ai/Step-5",
        quote: [
          "| StepFun | StepFun Step 5 | stepfun-ai/Step-5 | 1048576 | $1.00 | $0.10 | $2.70 | NVFP4 | Yes | - |",
        ],
        ids: ["together:stepfun-ai/Step-5"],
        inputPerMillionUsd: 1,
        outputPerMillionUsd: 2.7,
        cacheReadPerMillionUsd: 0.1,
      },
      {
        row: "Chat models: Input, Cached input, Output: thinkingmachines/Inkling-2-Small",
        quote: [
          "| Thinking Machines | Inkling 2 Small | thinkingmachines/Inkling-2-Small | 1048576 | $0.30 | $0.03 | $1.00 | NVFP4 | Yes | Yes |",
        ],
        ids: ["together:thinkingmachines/Inkling-2-Small"],
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 1,
        cacheReadPerMillionUsd: 0.03,
      },
      {
        row: "Chat models: Input, Cached input, Output: ricursive-ai/Ripple-65B-Preview",
        quote: [
          "| Ricursive | Ripple 65B Preview | ricursive-ai/Ripple-65B-Preview | 131072 | $0.20 | $0.02 | $0.60 | NVFP4 | Yes | Yes |",
        ],
        ids: ["together:ricursive-ai/Ripple-65B-Preview"],
        inputPerMillionUsd: 0.2,
        outputPerMillionUsd: 0.6,
        cacheReadPerMillionUsd: 0.02,
      },
      {
        row: "Chat models: Input, Cached input, Output: tencent/Hy4",
        quote: [
          "| Tencent | Hy4 | tencent/Hy4 | 1048576 | $0.834 | $0.042 | $2.501 | NVFP4 | Yes | Yes |",
        ],
        ids: ["together:tencent/Hy4"],
        inputPerMillionUsd: 0.834,
        outputPerMillionUsd: 2.501,
        cacheReadPerMillionUsd: 0.042,
      },
      {
        row: "Chat models: Input, Cached input, Output: moonshotai/Kimi-K3.1-Pro",
        quote: [
          "| Moonshot | Kimi K3.1 Pro | moonshotai/Kimi-K3.1-Pro | 1048576 | $2.00 | $0.20 | $10.00 | NVFP4 | Yes | Yes |",
        ],
        ids: ["together:moonshotai/Kimi-K3.1-Pro"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 10,
        cacheReadPerMillionUsd: 0.2,
      },
      {
        row: "Chat models: Input, Cached input, Output: MiniMaxAI/MiniMax-M3.1-Flash",
        quote: [
          "| MiniMax | MiniMax M3.1 Flash | MiniMaxAI/MiniMax-M3.1-Flash | 1048576 | $0.15 | $0.015 | $0.60 | NVFP4 | Yes | Yes |",
        ],
        ids: ["together:MiniMaxAI/MiniMax-M3.1-Flash"],
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.6,
        cacheReadPerMillionUsd: 0.015,
      },
    ],
  },
  {
    vendor: "Fireworks AI",
    url: "https://docs.fireworks.ai/serverless/pricing.md",
    accessedAt: "2026-12-23T16:09:27Z",
    sha256: "0d70baebfcdbf3cbbbc48eed140c3580ae49d16e854ea3209646c7c50cabc2fb",
    header: "Text and vision models | Model | Standard | Priority | Spot",
    columns: ["Model", "Standard", "Priority", "Spot"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Standard", pattern: "^\\$([0-9.]+) /" },
      cacheReadPerMillionUsd: {
        line: 0,
        column: "Standard",
        pattern: "^\\$[0-9.]+ / \\$([0-9.]+) /",
      },
      outputPerMillionUsd: { line: 0, column: "Standard", pattern: "/ \\$([0-9.]+)$" },
    },
    rows: [
      {
        row: "Text and vision models, Standard: input / cached input / output: GLM 5.3 Flash",
        quote: [
          "| [GLM 5.3 Flash](https://app.fireworks.ai/models/fireworks/glm-5p3-flash) | $0.15 / $0.03 / $0.50 | $0.1875 / $0.0375 / $0.625 | $0.075 / $0.015 / $0.25 |",
        ],
        ids: ["fireworks:accounts/fireworks/models/glm-5p3-flash"],
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.5,
        cacheReadPerMillionUsd: 0.03,
      },
      {
        row: "Text and vision models, Standard: input / cached input / output: DeepSeek V4.1 Flash 1214",
        quote: [
          "| [DeepSeek V4.1 Flash 1214](https://app.fireworks.ai/models/fireworks/deepseek-v4p1-flash-1214) | $0.15 / $0.003 / $0.60 | $0.1875 / $0.00375 / $0.75 | $0.075 / $0.0015 / $0.30 |",
        ],
        ids: ["fireworks:accounts/fireworks/models/deepseek-v4p1-flash-1214"],
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.6,
        cacheReadPerMillionUsd: 0.003,
      },
      {
        row: "Text and vision models, Standard: input / cached input / output: DeepSeek V4.1 Flash 1017",
        quote: [
          "| [DeepSeek V4.1 Flash 1017](https://app.fireworks.ai/models/fireworks/deepseek-v4p1-flash-1017) | $0.30 / $0.006 / $1.20 | $0.375 / $0.0075 / $1.50 | $0.15 / $0.003 / $0.60 |",
        ],
        ids: ["fireworks:accounts/fireworks/models/deepseek-v4p1-flash-1017"],
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 1.2,
        cacheReadPerMillionUsd: 0.006,
      },
      {
        row: "Text and vision models, Standard: input / cached input / output: Kimi K3.1 Pro",
        quote: [
          "| [Kimi K3.1 Pro](https://app.fireworks.ai/models/fireworks/kimi-k3p1-pro) | $2.00 / $0.20 / $10.00 | $3.00 / $0.30 / $15.00 | $1.00 / $0.10 / $5.00 |",
        ],
        ids: ["fireworks:accounts/fireworks/models/kimi-k3p1-pro"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 10,
        cacheReadPerMillionUsd: 0.2,
      },
      {
        row: "Text and vision models, Standard: input / cached input / output: Kimi K3",
        quote: [
          "| [Kimi K3](https://app.fireworks.ai/models/fireworks/kimi-k3) | $3.00 / $0.30 / $15.00 | $3.75 / $0.375 / $18.75 | $1.50 / $0.15 / $7.50 |",
        ],
        ids: ["fireworks:accounts/fireworks/models/kimi-k3"],
        inputPerMillionUsd: 3,
        outputPerMillionUsd: 15,
        cacheReadPerMillionUsd: 0.3,
      },
      {
        row: "Text and vision models, Standard: input / cached input / output: GLM 5.3",
        quote: [
          "| [GLM 5.3](https://app.fireworks.ai/models/fireworks/glm-5p3) | $1.40 / $0.26 / $4.40 | $1.75 / $0.325 / $5.50 | $0.70 / $0.13 / $2.20 |",
        ],
        ids: ["fireworks:accounts/fireworks/models/glm-5p3"],
        inputPerMillionUsd: 1.4,
        outputPerMillionUsd: 4.4,
        cacheReadPerMillionUsd: 0.26,
      },
      {
        row: "Text and vision models, Standard: input / cached input / output: Qwen 4 Max",
        quote: [
          "| [Qwen 4 Max](https://app.fireworks.ai/models/fireworks/qwen4-max) | $1.50 / $0.075 / $4.50 | $1.875 / $0.09375 / $5.625 | $0.75 / $0.0375 / $2.25 |",
        ],
        ids: ["fireworks:accounts/fireworks/models/qwen4-max"],
        inputPerMillionUsd: 1.5,
        outputPerMillionUsd: 4.5,
        cacheReadPerMillionUsd: 0.075,
      },
      {
        row: "Text and vision models, Standard: input / cached input / output: MiniMax M3.1 Flash",
        quote: [
          "| [MiniMax M3.1 Flash](https://app.fireworks.ai/models/fireworks/minimax-m3p1-flash) | $0.15 / $0.015 / $0.60 | $0.225 / $0.0225 / $0.90 | $0.075 / $0.0075 / $0.30 |",
        ],
        ids: ["fireworks:accounts/fireworks/models/minimax-m3p1-flash"],
        inputPerMillionUsd: 0.15,
        outputPerMillionUsd: 0.6,
        cacheReadPerMillionUsd: 0.015,
      },
    ],
  },
  {
    vendor: "Cerebras",
    url: "https://inference-docs.cerebras.ai/models/openai-oss.md",
    accessedAt: "2026-12-23T16:09:28Z",
    sha256: "ae46aee423349093734bdd1f3645a53315aa837381c388de3fac72ba41aee789",
    header: "Model ID",
    priceCells: {
      inputPerMillionUsd: { line: 1, pattern: "\\$([0-9.]+) per million input tokens" },
      outputPerMillionUsd: { line: 1, pattern: "\\$([0-9.]+) per million output tokens" },
    },
    rows: [
      {
        row: "Pricing: per million input tokens, per million output tokens, for gpt-oss-120b",
        quote: [
          "Model ID: `gpt-oss-120b`",
          "Pricing: $0.35 per million input tokens, $0.75 per million output tokens",
        ],
        ids: ["cerebras:gpt-oss-120b"],
        idSource: {
          url: "https://inference-docs.cerebras.ai/models/openai-oss.md",
          quote: "Model ID: `gpt-oss-120b`",
        },
        inputPerMillionUsd: 0.35,
        outputPerMillionUsd: 0.75,
      },
    ],
  },
  {
    vendor: "Cerebras",
    url: "https://inference-docs.cerebras.ai/models/inkling-2-small.md",
    accessedAt: "2026-12-23T16:15:32Z",
    sha256: "88f69c0c87bd32b183b655be36257dd75eededab6de3037cb4d8f33887ac5a7f",
    header: "Model ID",
    priceCells: {
      inputPerMillionUsd: { line: 1, pattern: "\\$([0-9.]+) per million input tokens" },
      outputPerMillionUsd: { line: 1, pattern: "\\$([0-9.]+) per million output tokens" },
    },
    rows: [
      {
        row: "Pricing: per million input tokens, per million output tokens, for inkling-2-small",
        quote: [
          "Model ID: `inkling-2-small`",
          "pricing: $0.19 per million input tokens and $1.50 per million output tokens",
        ],
        ids: ["cerebras:inkling-2-small"],
        idSource: {
          url: "https://inference-docs.cerebras.ai/models/inkling-2-small.md",
          quote: "Model ID: `inkling-2-small`",
        },
        inputPerMillionUsd: 0.19,
        outputPerMillionUsd: 1.5,
      },
    ],
  },
  {
    vendor: "Cerebras",
    url: "https://inference-docs.cerebras.ai/models/qwen-3.8-27b.md",
    accessedAt: "2026-12-23T16:15:33Z",
    sha256: "5822dec50a7cc29d6163c44359656109154ed7579f6b238f7ec80bc4d46554cc",
    header: "Model ID",
    priceCells: {
      inputPerMillionUsd: { line: 1, pattern: "\\$([0-9.]+) per million input tokens" },
      outputPerMillionUsd: { line: 1, pattern: "\\$([0-9.]+) per million output tokens" },
    },
    rows: [
      {
        row: "Pricing: per million input tokens, per million output tokens, for qwen-3.8-27b",
        quote: [
          "Model ID: `qwen-3.8-27b`",
          "Pricing: $0.99 per million input tokens and $1.49 per million output tokens",
        ],
        ids: ["cerebras:qwen-3.8-27b"],
        idSource: {
          url: "https://inference-docs.cerebras.ai/models/qwen-3.8-27b.md",
          quote: "Model ID: `qwen-3.8-27b`",
        },
        inputPerMillionUsd: 0.99,
        outputPerMillionUsd: 1.49,
      },
    ],
  },
  {
    vendor: "Baseten",
    url: "https://www.baseten.co/pricing/",
    accessedAt: "2026-12-23T16:09:28Z",
    sha256: "3e211c3706540fe330cec617877448bb955aeaf3a3c3b4d818031eb90088768e",
    header: "Model APIs | Model | Input | Cache input | Output",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\| Input\\$([0-9.]+)" },
      outputPerMillionUsd: { line: 0, pattern: "\\| Output\\$([0-9.]+)" },
    },
    rows: [
      {
        row: "Model APIs: Input, Output: GPT OSS 120B",
        quote: ["ModelGPT OSS 120B | Input$0.10 | Cache input— | Output$0.50"],
        ids: ["baseten:openai/gpt-oss-120b"],
        inputPerMillionUsd: 0.1,
        outputPerMillionUsd: 0.5,
      },
    ],
  },
  {
    vendor: "Upstage",
    // The page also prints a lower price for a limited time; the list has the regular one.
    url: "https://console.upstage.ai/docs/models/solar-pro-4.md",
    accessedAt: "2026-12-23T16:26:44Z",
    sha256: "c74a06d49d586936b05fa9e0c1b152da10ad8ad7175ab2d50d46bd9c0e1f8678",
    header: "List price",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+) input" },
      outputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+) output" },
      cacheReadPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+) cached" },
    },
    rows: [
      {
        row: "input, output, cached per 1M tokens: Solar Pro 4",
        quote: ["$0.30 input / $1.20 output / $0.06 cached per 1M tokens"],
        ids: ["upstage:solar-pro-4"],
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 1.2,
        cacheReadPerMillionUsd: 0.06,
      },
    ],
  },
  {
    vendor: "SiliconFlow",
    url: "https://www.siliconflow.com/models/qwen2-5-7b-instruct",
    accessedAt: "2026-12-23T16:16:38Z",
    sha256: "92bc1b69114646cf78f303adb78e55731138f52950cefa69179c4d634a3a90f0",
    header: "Qwen/Qwen2.5-7B-Instruct | Input Price | Output Price",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "Input Price \\| \\$([0-9.]+)/ M Tokens" },
      outputPerMillionUsd: { line: 0, pattern: "Output Price \\| \\$([0-9.]+)/ M Tokens" },
    },
    rows: [
      {
        row: "Qwen/Qwen2.5-7B-Instruct: Input Price, Output Price",
        quote: ["Input Price | $0.05/ M Tokens | Output Price | $0.05/ M Tokens"],
        ids: ["siliconflow:Qwen/Qwen2.5-7B-Instruct"],
        inputPerMillionUsd: 0.05,
        outputPerMillionUsd: 0.05,
      },
    ],
  },
  {
    vendor: "DeepInfra",
    url: "https://deepinfra.com/pricing",
    accessedAt: "2026-12-23T16:09:28Z",
    sha256: "b68a670aba2616d1ba7f025ead7fd50c6f2cbf9325f73fd4819791b528009714",
    header: "Model | Context | $ per 1M input tokens | $ per 1M output tokens",
    columns: ["Model", "Context", "$ per 1M input tokens", "$ per 1M output tokens"],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "$ per 1M input tokens" },
      outputPerMillionUsd: { line: 0, column: "$ per 1M output tokens" },
    },
    rows: [
      {
        row: "Token pricing: input tokens, output tokens, for Llama-3.3-70B-Instruct-Turbo",
        quote: ["Llama-3.3-70B-Instruct-Turbo | 128k | $0.10 | $0.32"],
        ids: ["deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo"],
        inputPerMillionUsd: 0.1,
        outputPerMillionUsd: 0.32,
      },
    ],
  },
  {
    vendor: "SambaNova",
    url: "https://cloud.sambanova.ai/plans/pricing",
    accessedAt: "2026-12-23T16:09:28Z",
    sha256: "d9c00e5eabc0b73961e767426a9af88489a18b1c75defea60913aefd468662e3",
    header: "Model | Cached Input Tokens | Input (per 1M tokens) | Output (per 1M tokens)",
    columns: ["Model", "Cached Input Tokens", "Input (per 1M tokens)", "Output (per 1M tokens)"],
    amount: "([0-9]+(?:\\.[0-9]+)?) USD",
    priceCells: {
      cacheReadPerMillionUsd: { line: 0, column: "Cached Input Tokens" },
      inputPerMillionUsd: { line: 0, column: "Input (per 1M tokens)" },
      outputPerMillionUsd: { line: 0, column: "Output (per 1M tokens)" },
    },
    rows: [
      {
        row: "Cached Input Tokens, Input, Output: MiniMax-M3.1-Flash",
        quote: ["MiniMax-M3.1-Flash | 0.03 USD | 0.30 USD | 1.20 USD"],
        ids: ["sambanova:MiniMax-M3.1-Flash"],
        inputPerMillionUsd: 0.3,
        outputPerMillionUsd: 1.2,
        cacheReadPerMillionUsd: 0.03,
      },
      {
        row: "Cached Input Tokens, Input, Output: gpt-oss-120b",
        quote: ["gpt-oss-120b | N/A | 0.22 USD | 0.59 USD"],
        ids: ["sambanova:gpt-oss-120b"],
        inputPerMillionUsd: 0.22,
        outputPerMillionUsd: 0.59,
      },
      {
        row: "Cached Input Tokens, Input, Output: gemma-4-31B-it",
        quote: ["gemma-4-31B-it | N/A | 0.38 USD | 1.15 USD"],
        ids: ["sambanova:gemma-4-31B-it"],
        inputPerMillionUsd: 0.38,
        outputPerMillionUsd: 1.15,
      },
      {
        row: "Cached Input Tokens, Input, Output: GLM-5.3",
        quote: ["GLM-5.3 | 0.14 USD | 2.80 USD | 8.80 USD"],
        ids: ["sambanova:GLM-5.3"],
        inputPerMillionUsd: 2.8,
        outputPerMillionUsd: 8.8,
        cacheReadPerMillionUsd: 0.14,
      },
    ],
  },
  {
    vendor: "AI/ML API",
    url: "https://aimlapi.com/ai-ml-api-pricing",
    accessedAt: "2026-12-23T16:09:29Z",
    sha256: "80da74f6f5f90cac80b42d59c36ed2a425ca5fcb32481c7aa9187b889626f11c",
    header: "Provider | Model | Modalities | Capabilities | Context | Input | Output | Links",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\| \\$([0-9.]+)cache" },
      cacheReadPerMillionUsd: { line: 0, pattern: "cache \\$([0-9.]+)" },
      outputPerMillionUsd: { line: 0, pattern: "\\| \\$([0-9.]+)$" },
    },
    rows: [
      {
        row: "Input (cache), Output: Gemma 3 (4B)",
        quote: ["Google | Gemma 3 (4B) | → | | 128K tokens | $0.0529cache $0.0423 | $0.1058"],
        ids: ["aimlapi:google/gemma-3-4b-it"],
        inputPerMillionUsd: 0.0529,
        outputPerMillionUsd: 0.1058,
        cacheReadPerMillionUsd: 0.0423,
      },
    ],
  },
  {
    vendor: "Telnyx",
    // The page has one table each for its Flex, Default and Priority tiers, in that order.
    url: "https://telnyx.com/pricing/inference-api",
    accessedAt: "2026-12-23T16:09:29Z",
    sha256: "d47edcd8e3b3cb53bb212915a380a0806f7c104fdacb7e55ee12027185caec55",
    header: "Chat completions pricing (per 1M tokens)",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\| Input: \\$([0-9.]+)" },
      cacheReadPerMillionUsd: { line: 0, pattern: "\\| Cached Input: \\$([0-9.]+)" },
      outputPerMillionUsd: { line: 0, pattern: "\\| Output: \\$([0-9.]+)" },
    },
    rows: [
      {
        row: "Chat completions pricing, Default: Input, Cached Input, Output: GLM-5.3 Flash",
        quote: [
          "GLM-5.3 Flash — Fast, efficient inference | Input: $0.135 / 1M tokens | Cached Input: $0.027 / 1M tokens | Output: $0.450 / 1M tokens",
        ],
        ids: ["telnyx:zai-org/GLM-5.3-Flash"],
        inputPerMillionUsd: 0.135,
        outputPerMillionUsd: 0.45,
        cacheReadPerMillionUsd: 0.027,
      },
    ],
  },
  {
    vendor: "DigitalOcean",
    url: "https://docs.digitalocean.com/products/inference/details/pricing/index.html.md",
    accessedAt: "2026-12-23T16:15:33Z",
    sha256: "bce74322d05a4da6ea9b2a7356f387ca933e86e33b7ff4a12f27c3bb5bb1abde",
    header: "Model | Pricing",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "Input \\$([0-9.]+);" },
      outputPerMillionUsd: { line: 0, pattern: "Output \\$([0-9.]+)\\." },
    },
    rows: [
      {
        row: "Standard, All prompts: Input, Output: gpt-oss-120b",
        quote: [
          "| [gpt-oss-120b](https://platform.openai.com/docs/models/gpt-oss-120b) | USD per 1 million tokens. Standard, All prompts: Input $0.10; Output $0.70. |",
        ],
        ids: ["digitalocean:openai-gpt-oss-120b"],
        inputPerMillionUsd: 0.1,
        outputPerMillionUsd: 0.7,
      },
    ],
  },
  {
    vendor: "Poe",
    // Poe's model pages print no price signed out; its public model list does, in US dollars per token.
    url: "https://api.poe.com/v1/models",
    accessedAt: "2026-12-23T16:09:27Z",
    sha256: "478268d27ba55d7e7de30e54ec414c2d95ce819beeba223f61cbb9593dfa26e2",
    header: "Model list: pricing, US dollars per token",
    amount: '"([0-9.]+)"',
    perTokenAmounts: true,
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: '"prompt":"([0-9.]+)"' },
      outputPerMillionUsd: { line: 0, pattern: '"completion":"([0-9.]+)"' },
      cacheReadPerMillionUsd: { line: 0, pattern: '"input_cache_read":"([0-9.]+)"' },
    },
    rows: [
      {
        row: "Model list, per token: prompt, completion, input_cache_read: claude-sonnet-5.5",
        quote: [
          '{"id":"claude-sonnet-5.5","pricing":{"prompt":"0.0000020202","completion":"0.000010101","image":null,"request":null,"input_cache_read":"0.000000202","input_cache_write":null}}',
        ],
        ids: ["poe:claude-sonnet-5.5"],
        inputPerMillionUsd: 2.0202,
        outputPerMillionUsd: 10.101,
        cacheReadPerMillionUsd: 0.202,
      },
    ],
  },
  {
    vendor: "OpenRouter",
    url: "https://openrouter.ai/openai/gpt-6.2-sol",
    accessedAt: "2026-12-23T16:15:33Z",
    sha256: "96113caa056032eba25a10e1b442d70a68faeee7adfa4fedb912f8d83ed9da86",
    header: "How much does GPT-6.2 Sol cost?",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M input tokens" },
      outputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M output tokens" },
      cacheReadPerMillionUsd: { line: 0, pattern: "Cache Read at \\$([0-9.]+)/M tokens" },
      cacheWritePerMillionUsd: { line: 0, pattern: "Cache Write at \\$([0-9.]+)/M tokens" },
    },
    rows: [
      {
        row: "How much does GPT-6.2 Sol cost? (input, output, Cache Read, Cache Write; below 272,000 prompt tokens)",
        quote: [
          "GPT-6.2 Sol costs $2.00/M input tokens and $10.00/M output tokens, with separate rates for Cache Read at $0.10/M tokens, Cache Write at $2.50/M tokens, and Web Search at $10.00/1K calls.",
        ],
        ids: ["openrouter:openai/gpt-6.2-sol"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 10,
        cacheReadPerMillionUsd: 0.1,
        cacheWritePerMillionUsd: 2.5,
      },
    ],
  },
  {
    vendor: "OpenRouter",
    url: "https://openrouter.ai/anthropic/claude-opus-5.6",
    accessedAt: "2026-12-23T16:15:33Z",
    sha256: "db82228433e48925a384d78929fcce404d2207f80b0c82be3d80af9f0086db3a",
    header: "How much does Claude Opus 5.6 cost?",
    priceCells: {
      inputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M input tokens" },
      outputPerMillionUsd: { line: 0, pattern: "\\$([0-9.]+)/M output tokens" },
      cacheReadPerMillionUsd: { line: 0, pattern: "Cache Read at \\$([0-9.]+)/M tokens" },
      cacheWritePerMillionUsd: { line: 0, pattern: "Cache Write at \\$([0-9.]+)/M tokens" },
    },
    rows: [
      {
        row: "How much does Claude Opus 5.6 cost? (input, output, Cache Read, Cache Write)",
        quote: [
          "Claude Opus 5.6 costs $4.00/M input tokens and $20.00/M output tokens, with separate rates for Cache Read at $0.20/M tokens, Cache Write at $5.00/M tokens, and Cache Write (1h) at $8.00/M tokens.",
        ],
        ids: ["openrouter:anthropic/claude-opus-5.6", "openrouter:anthropic/claude-opus-5-6"],
        inputPerMillionUsd: 4,
        outputPerMillionUsd: 20,
        cacheReadPerMillionUsd: 0.2,
        cacheWritePerMillionUsd: 5,
      },
    ],
  },
  {
    vendor: "Anthropic",
    url: "https://platform.claude.com/docs/en/about-claude/pricing.md",
    accessedAt: "2026-12-23T06:29:46Z",
    sha256: "04f664dbf11c8bcafb8317f951666f3b4d736c542b754cb82b47c92933d7d5c2",
    header:
      "Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens",
    columns: [
      "Model",
      "Base input tokens",
      "5m cache writes",
      "1h cache writes",
      "Cache hits and refreshes",
      "Output tokens",
    ],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Base input tokens" },
      cacheWritePerMillionUsd: { line: 0, column: "5m cache writes" },
      cacheReadPerMillionUsd: { line: 0, column: "Cache hits and refreshes" },
      outputPerMillionUsd: { line: 0, column: "Output tokens" },
    },
    rows: [
      {
        row: "Model pricing: Base input tokens, 5m cache writes, Cache hits and refreshes, Output tokens: Claude Sonnet 5.6",
        quote: [
          "| Claude Sonnet 5.6 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok<sup>2</sup> | $10 / MTok |",
        ],
        ids: ["anthropic:claude-sonnet-5-6", "claude:claude-sonnet-5-6"],
        idSource: {
          url: "https://platform.claude.com/docs/en/models/overview.md",
          quote:
            "| Claude API ID | `claude-fable-5-2` | `claude-opus-5-6` | `claude-sonnet-5-6` | `claude-haiku-5-5` |",
        },
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 10,
        cacheReadPerMillionUsd: 0.1,
        cacheWritePerMillionUsd: 2.5,
      },
      {
        row: "Model pricing: Base input tokens, 5m cache writes, Cache hits and refreshes, Output tokens: Claude Opus 4.7",
        quote: [
          "| Claude Opus 4.7 | $5 / MTok | $6.25 / MTok | $10 / MTok | $0.50 / MTok | $25 / MTok |",
        ],
        ids: ["anthropic:claude-opus-4-7", "claude:claude-opus-4-7"],
        inputPerMillionUsd: 5,
        outputPerMillionUsd: 25,
        cacheReadPerMillionUsd: 0.5,
        cacheWritePerMillionUsd: 6.25,
      },
      {
        row: "Model pricing: Base input tokens, 5m cache writes, Cache hits and refreshes, Output tokens: Claude Haiku 5.5 (for prompts up to 100,000 tokens)",
        quote: [
          "| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |",
        ],
        ids: ["anthropic:claude-haiku-5-5", "claude:claude-haiku-5-5"],
        idSource: {
          url: "https://platform.claude.com/docs/en/models/overview.md",
          quote:
            "| Claude API ID | `claude-fable-5-2` | `claude-opus-5-6` | `claude-sonnet-5-6` | `claude-haiku-5-5` |",
        },
        inputPerMillionUsd: 0.1,
        outputPerMillionUsd: 0.5,
        cacheReadPerMillionUsd: 0.01,
        cacheWritePerMillionUsd: 0.125,
      },
    ],
  },
  {
    vendor: "OpenAI",
    url: "https://developers.openai.com/api/docs/pricing.md",
    accessedAt: "2026-12-23T03:07:33Z",
    sha256: "6afeb283f6b6c552a91a5157be8b1c81dc9090d0f189e1f7ad8988fbf4917030",
    header:
      "Standard pricing data | Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input | Long context 30m write | Long context 12h write",
    columns: [
      "Model",
      "Short context input",
      "Short context output",
      "Short context cached input",
      "Short context 30m write",
      "Short context 12h write",
      "Long context input",
      "Long context output",
      "Long context cached input",
      "Long context 30m write",
      "Long context 12h write",
    ],
    priceCells: {
      inputPerMillionUsd: { line: 0, column: "Short context input" },
      outputPerMillionUsd: { line: 0, column: "Short context output" },
      cacheReadPerMillionUsd: { line: 0, column: "Short context cached input" },
      cacheWritePerMillionUsd: { line: 0, column: "Short context 30m write" },
    },
    rows: [
      {
        row: "Standard pricing data, up to 272,000 input tokens: Short context input, output, cached input, 30m write: gpt-5.5",
        quote: [
          "gpt-5.5 (<272K context length) | $5.00 | $30.00 | $0.50 | - | - | $10.00 | $45.00 | $1.00 | - | -",
        ],
        ids: ["openai:gpt-5.5"],
        inputPerMillionUsd: 5,
        outputPerMillionUsd: 30,
        cacheReadPerMillionUsd: 0.5,
      },
      {
        row: "Standard pricing data, up to 272,000 input tokens: Short context input, output, cached input, 30m write: gpt-5.6-sol",
        quote: [
          "gpt-5.6-sol | $5.00 | $30.00 | $0.50 | $6.25 | $12.50 | $10.00 | $45.00 | $1.00 | $12.50 | $25.00",
        ],
        ids: ["openai:gpt-5.6-sol"],
        inputPerMillionUsd: 5,
        outputPerMillionUsd: 30,
        cacheReadPerMillionUsd: 0.5,
        cacheWritePerMillionUsd: 6.25,
      },
      {
        row: "Standard pricing data, up to 272,000 input tokens: Short context input, output, cached input, 30m write: gpt-5.6-terra",
        quote: [
          "gpt-5.6-terra | $2.00 | $12.00 | $0.20 | $2.50 | $5.00 | $4.00 | $18.00 | $0.40 | $5.00 | $10.00",
        ],
        ids: ["openai:gpt-5.6-terra"],
        inputPerMillionUsd: 2,
        outputPerMillionUsd: 12,
        cacheReadPerMillionUsd: 0.2,
        cacheWritePerMillionUsd: 2.5,
      },
      {
        row: "Standard pricing data, up to 272,000 input tokens: Short context input, output, cached input, 30m write: gpt-5.6-luna",
        quote: [
          "gpt-5.6-luna | $0.20 | $1.20 | $0.02 | $0.25 | $0.50 | $0.40 | $1.80 | $0.04 | $0.50 | $1.00",
        ],
        ids: ["openai:gpt-5.6-luna"],
        inputPerMillionUsd: 0.2,
        outputPerMillionUsd: 1.2,
        cacheReadPerMillionUsd: 0.02,
        cacheWritePerMillionUsd: 0.25,
      },
    ],
  },
];
/**
 * The rows that print a model's price for a long prompt: the smallest prompt that has it, the words that say so, and the
 * cells of the input, output, cached input and cache-write price. The same readings as the pages above.
 */
export const LONG_PROMPT_ROWS: readonly {
  readonly id: string;
  readonly from: number;
  readonly words: string;
  readonly quote: string;
  readonly cells: readonly number[];
}[] = [
  {
    id: "xai:grok-4.3",
    from: 200_000,
    words: "≥ 200k prompt tokens",
    quote: "| grok-4.3 (≥ 200k prompt tokens) | 1M | $2.50 | $0.40 | $5.00 |",
    cells: [2, 4, 3],
  },
  {
    id: "xai:grok-4.7",
    from: 200_000,
    words: "≥ 200k prompt tokens",
    quote: "| grok-4.7 (≥ 200k prompt tokens) | 500k | $4.00 | $1.00 | $12.00 |",
    cells: [2, 4, 3],
  },
  {
    id: "xai:grok-4.6",
    from: 200_000,
    words: "≥ 200k prompt tokens",
    quote: "| grok-4.6 (≥ 200k prompt tokens) | 500k | $4.00 | $1.00 | $12.00 |",
    cells: [2, 4, 3],
  },
  {
    id: "xai:grok-4.5",
    from: 200_000,
    words: "≥ 200k prompt tokens",
    quote: "| grok-4.5 (≥ 200k prompt tokens) | 500k | $4.00 | $0.60 | $12.00 |",
    cells: [2, 4, 3],
  },
  {
    id: "xai:grok-4.20-0309-reasoning",
    from: 200_000,
    words: "≥ 200k prompt tokens",
    quote: "| grok-4.20-0309-reasoning (≥ 200k prompt tokens) | 1M | $2.50 | $0.40 | $5.00 |",
    cells: [2, 4, 3],
  },
  {
    id: "xai:grok-4.20-0309-non-reasoning",
    from: 200_000,
    words: "≥ 200k prompt tokens",
    quote: "| grok-4.20-0309-non-reasoning (≥ 200k prompt tokens) | 1M | $2.50 | $0.40 | $5.00 |",
    cells: [2, 4, 3],
  },
  {
    id: "anthropic:claude-haiku-5-5",
    from: 100_001,
    words: "for prompts over 100,000 tokens",
    quote:
      "| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |",
    cells: [1, 5, 4, 2],
  },
];
/** Telnyx's Priority table prints this for the model its Default table prices above. */
export const TELNYX_PRIORITY_ROW = {
  id: "telnyx:zai-org/GLM-5.3-Flash",
  quote:
    "GLM-5.3 Flash — Fast, efficient inference | Input: $1.350 / 1M tokens | Cached Input: $0.270 / 1M tokens | Output: $4.500 / 1M tokens",
};
