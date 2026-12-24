---
"@omega/cli": patch
---

Fixed: when an answer from the Future AGI gateway (`--backend gateway`) breaks off or goes silent, `/cost` and the session budgets now count its tokens. The gateway reports none for such an answer, so they are an estimate, the prompt and the part that came, and `/cost` marks them `estimated`. An answer that went silent is asked for once more, as before, and may be charged for as well. A team member asks again only when the rest of `--token-budget` or `--cost-budget-usd` covers it.
