---
"@omega/core": minor
"@omega/cli": minor
"@omega/studio": minor
---

Fixed: four more places count a call at the price of the service tier that served it and of its own prompt length: the trajectory that `--atif-path` writes, `omega.usage.cost_usd` on exported traces, the cost of a `model.judge` eval, and the cost of each call and of Try this call in Omega Studio. They counted a call on OpenAI's priority tier, a Claude call in fast mode, and an OpenAI prompt of more than 272,000 input tokens at the standard price, which was about half of what the vendor billed.

The cost of a `model.judge` eval now also counts reasoning tokens, at the output price, and cached input at its own price.

Upgrade: the same runs show a higher cost in these places. Nothing stops earlier: none of them is a budget. In Studio, a price you set for a model is used as you wrote it, for every call.

Added: a `model.responded` trace event has `serviceTier`, the tier or speed the vendor says served the call.
