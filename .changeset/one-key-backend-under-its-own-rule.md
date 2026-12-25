---
"@omega/cli": patch
"@omega/studio": minor
---

Changed: a list in `auth.allowedProviders` that names `future-agi` or `gateway` now also permits `--backend openai`, and the same for other providers, when only `AGENTCC_API_KEY` is set. Future AGI answers there. Before, such a list permitted `--model openai/<model>` in that set-up, but not `--backend openai`. `omega serve`, `omega dev` and `omega acp` go by the provider they are to use: such a list permits it when the provider says that the key of Future AGI pays, and not when the project gives it a key of its own.
In code, `StudioServedModel` of `@omega/studio` also holds the provider's `billingSource`.
