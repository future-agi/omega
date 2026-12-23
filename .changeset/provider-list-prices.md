---
"@omega/core": minor
"@omega/cli": minor
---

Added: `omega chat` has list prices for the default models of Groq, xAI, Mistral, Qwen, Moonshot, Z.AI, Poe, Together AI, Fireworks AI, Cerebras, Baseten, Upstage, SiliconFlow, DeepInfra, SambaNova, AI/ML API, Telnyx and DigitalOcean, and for other models of these providers that `/model` lists first. `/cost` shows their turns in dollars, and `--max-budget-usd`, which refused to start on them, now works. `gpt-5.5`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `claude-haiku-5-5`, `claude-sonnet-5-6`, `claude-opus-4-7` and two more OpenRouter models have a price too. Each price is from the provider's own page, read on 23 December 2026, with its rates for cached input and long prompts where the page prints them.

Added: for a model with no list price, `/cost`, `--cost-budget-usd` and `--max-budget-usd` use the price in your own `~/.omega/models.json`. Set it with `omega models add <model> --provider <provider> --input-price <usd> --output-price <usd>`. A list price of Omega wins over it, a price of 0 is not used, and a project's `.omega/models.json` never sets a price.

Changed: when a model has no price, `/cost` and the refusals of `--max-budget-usd` and `omega society run --cost-budget-usd` name the model and your own `models.json`: `no list price known for <model>, your own models.json can set one`. The refusal of `--max-budget-usd` also lists models of the same provider that have a price, and the command that sets yours.

Fixed: a call on OpenRouter with exactly 272,000 input tokens counts at the long-prompt price, as OpenRouter bills it, and its default model `openai/gpt-6-luna` is given at most 271,999.

Upgrade: a script that looks for `price unknown for this model` in the `reason` of `/cost --json` or in a refusal should look for `no list price known`. With `--cost-budget-usd`, the chat now warns about dollars on the providers above and on a model your own `models.json` prices, where it could warn on tokens only. In `@omega/core`, `OMEGA_MODEL_LIST_PRICES` has more rows; `spendBudget` still uses only the rows marked `builtIn`, which now include `openrouter:openai/gpt-6.2-sol`, `openrouter:anthropic/claude-opus-5.6`, `anthropic:claude-sonnet-5-6` and `anthropic:claude-opus-4-7`.
