---
"@omega/cli": patch
---
Security: allow rules match a provider only by its own name. A rule in `models.allowlist` that puts a provider in front, such as `google/*` or `google:*`, permits that provider when it is named by its own id. When a rule names it in another way, the refusal says which id the rule needs. Rules in `models.denylist` are unchanged. As before, `gemini/*` permits `--model gemini/<id>` at Google, and `claude/*` permits `--model claude/<id>` at Anthropic.

Upgrade: in `models.allowlist`, write each provider by its own id, such as `google`, `vertex` or `claude-code`. When a rule uses another name, the refusal says which id it needs. `omega provider list` shows the ids of the providers set up on this computer.
