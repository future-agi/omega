---
"@omega/cli": patch
---

Fixed: a team of agents starts without asking the model first who fits which role. Each role goes to the agent that was made for it, so a team of eight sends up to eight requests less before the work begins. This holds in `omega chat` and in `omega society run` on the `fixed` and `tree` routes.
