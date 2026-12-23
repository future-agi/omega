---
"@omega/cli": minor
---

Changed: at a provider you added yourself in `models.json`, the price you wrote for a model comes before Omega's list price, in `/cost`, `--cost-budget-usd`, `--max-budget-usd` and the cost budget of `omega society run`. Before, a model name that Omega lists for another vendor, such as `gpt-4.1`, was counted at that vendor's price. A price with a 0 in it is still not used, and Omega's list price stays first at the providers Omega knows.

Changed: when your own `models.json` has an error, the refusal of `--max-budget-usd` says to correct the file first.

Upgrade: if you wrote a price for a model at a provider you added, and Omega lists that model for another vendor, budgets now count your price. A budget is reached sooner when your price is the higher one, and later when it is the lower one.
