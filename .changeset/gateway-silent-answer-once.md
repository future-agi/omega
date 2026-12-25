---
"@omega/cli": patch
---

Fixed: when an answer from the Future AGI gateway (`--backend gateway`) breaks off or goes silent, `/cost` and the session budgets now count its tokens. The gateway reports none for such an answer, so they are an estimate, the prompt and the part that came, and `/cost` marks them `estimated`. The token numbers after such an answer are therefore higher than before. An answer that went silent is asked for once more, as before, and may be charged for as well. A team member asks again only when the rest of `--token-budget` or `--cost-budget-usd` covers it. The lost answer counts against `--cost-budget-usd` with what the gateway's finished answers in this chat cost on average, and with nothing before the first of them. `omega society run --token-budget` follows the same rule: its `Usage` line counts the silent request, and the run says so when it stops because the rest does not cover asking again.
