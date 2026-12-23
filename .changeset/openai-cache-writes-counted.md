---
"@omega/core": patch
---

Fixed: the tokens OpenAI reports as written to its prompt cache are now counted at the cache-write price. For the GPT-6 models a cache write costs 1.25 times the input price ($10 instead of $8 per million tokens for `gpt-6.3-astra`), but Omega counted it as plain input, so `/cost`, the trajectory export, `--max-budget-usd` and a `spendBudget` were up to a fifth too low on a call that writes most of its prompt to the cache. This holds for every server that reports `cache_write_tokens` the way OpenAI does. A model with no cache-write price is counted as before.

Upgrade: a chat or an agent with a USD budget on a GPT-6 model may stop after fewer calls, because cache writes count for what they cost. Raise the limit to keep the same number of calls. The `usage` of these calls now also has `cacheWriteInputTokens`.
