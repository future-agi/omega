---
"@omega/cli": patch
---

Fixed: `/cost` and `--cost-budget-usd` count Z.AI models at the prices of Z.AI's own API. They used the lower prices of its mainland China platform, so a budget let through up to twice the money you set. The bundled model list and prices for all providers are renewed as well, from models.dev on 23 December 2026: it has the newest models and no longer lists ones their providers have ended.
