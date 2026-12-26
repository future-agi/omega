---
"@omega/core": minor
"@omega/cli": minor
---

Fixed: `omega chat` and `omega society run` count a Claude call that ran in fast mode at Anthropic's fast mode price, which is twice the standard price. With `/fast on`, `/cost`, `--cost-budget-usd` and `--max-budget-usd` counted half of what the call cost. A call that Anthropic served at standard speed still counts at the standard price.

`claude-fable-5-2` and `claude-mythos-5-2`, two of the models with a fast mode, now have a built-in price: $8 input and $40 output per million tokens, with $0.20 cached input and $10 cache writes. Before, a chat on them showed no cost, and `--max-budget-usd` refused to start.

Upgrade: a chat with a cost limit and `/fast on` now stops after fewer calls, because each call counts for what it costs. To get more calls from the same limit, use `/fast off` or raise the limit.

Added: `@omega/core` exports `modelResponseServiceTier`, which gives the service tier or speed that an answer says served it, and `modelCallPrice` prices Claude's fast mode. `spendBudget` does not use them: it still counts one price per model.
