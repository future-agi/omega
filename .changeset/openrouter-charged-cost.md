---
"@omega/cli": patch
---

Fixed: in `omega chat`, the session total of `/cost` counts what OpenRouter says it charged for a model without a list price. Calls on your own provider key stay without a price. `--cost-budget-usd` counts the same amounts; `--max-budget-usd` still needs a model with a list price.
