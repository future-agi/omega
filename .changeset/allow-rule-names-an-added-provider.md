---
"@omega/cli": patch
---

Changed: in the admin's model policy, an allowlist rule permits a provider that a person added only when it matches that provider's own id or the model's ID as it is written; a star reads as before, so `claude-*` also permits one added as `claude-box`, and `openai/*` a model whose ID is `openai/m1`. With a provider added as `claude`, `claude/*` in `models.allowlist` permits it and `anthropic/*` does not, in `/model`, `/cd`, `/getstarted use` and the model picker, and for ids such as `x-ai` in every command that calls a model too. Denylist rules block what they blocked: `anthropic/*` also blocks a provider added as `claude`.

Upgrade: for a provider added under another name of a vendor, such as `x-ai` for xAI, put its id on the list (`x-ai/*`) beside the rule for the vendor.
