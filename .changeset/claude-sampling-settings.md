---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on Anthropic's Messages API, a `temperature`, `topP` or `topK` no longer ends with a 400 on Claude Opus 4.7 and later, Sonnet 5 and later, Haiku 5.5 and Fable 5 and later, which take none of the three. Omega leaves it out, as it does for the OpenAI models that take no temperature. `appliedDefaults.notSent` of the `model.requested` trace event names it, and `omega run` says it in one line.
