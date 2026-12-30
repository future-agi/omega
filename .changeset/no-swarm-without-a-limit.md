---
"@omega/cli": minor
"@omega/studio-ui": minor
"@omega/studio": minor
---

Added: no swarm starts without a limit. `omega society run` without a budget stops at 1,000,000 tokens for each agent, 10,000,000 at least, with exit code 3; `--token-budget` or `--cost-budget-usd` sets another limit. In `omega chat` a team of more than ten agents has the same default when no `/budget` is set, and `/society-config agents` with more than ten takes effect when it is typed a second time. Studio shows a card before a society starts, with the most agents and the tokens at which it stops.
