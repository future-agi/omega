---
"@omega/cli": patch
---

Changed: a list in `auth.allowedProviders` that names `future-agi` or `gateway` now also permits `--backend openai`, and the same for other providers, when only `AGENTCC_API_KEY` is set. Future AGI answers there. Before, such a list permitted `--model openai/<model>` in that set-up, but not `--backend openai`. `omega acp` goes by the provider it is to use: such a list permits it when the provider says that the key of Future AGI pays.
