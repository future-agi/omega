---
"@omega/cli": patch
---

Changed: `auth.allowedProviders` in the managed settings goes by the key that answers. When a provider has no key of its own, `AGENTCC_API_KEY` answers for it, and the request goes to Future AGI. A list such as `["openai"]` permitted that before, because Omega compared only the name of the provider. Now it has to name `future-agi` or `gateway`, and the refusal says which key would answer. `omega acp` and `omega hub run --live` go by the same, also when the key of the provider comes from the project and not from your shell: `auth.allowedLoginMethods` takes it as `api-key`.

Upgrade: when your company's people use `AGENTCC_API_KEY`, also for the models of other providers, add `"future-agi"` to `auth.allowedProviders`.
