---
"@omega/core": patch
---

Fixed: `gemini-3.8-flash` through Google and Claude Opus 5.6 through OpenRouter now have a built-in price. So `omega chat` shows what they cost, `--cost-budget-usd` counts them, and a spend budget accepts them without a `priceTable`.

`gemini-3.8-flash` is priced at $1.50 input and $7.50 output per million tokens, Google's rate from 1 January 2027. Until then Google bills half of that, so the cost shown is too high and a budget stops earlier.
