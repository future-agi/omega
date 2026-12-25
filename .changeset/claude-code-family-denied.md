---
"@omega/cli": patch
---

Security: with Claude Code, a denylist rule with a short name written out (`sonnet`, `sonnet*`, `anthropic/sonnet`, `claude-code/sonnet`) blocks every Claude model of that family, also when it is named by its full name (`claude-sonnet-5-5`) or its ID on Bedrock or Vertex AI. Such a rule also blocks the names `best`, `default` and `opusplan`, for which Claude Code picks the model itself. A broader pattern (`s*`) covers the short name, and allowlist rules and other providers do not change.

Upgrade: with a short name on your denylist, name a permitted model in commands and scripts that use Claude Code. When nobody names one, `omega chat --backend claude-code` starts with `claude-opus-5-5`, so with `opus` on the denylist add, for example, `--model sonnet`. To keep some models of a family, put the full names of the models to block on the denylist, such as `claude-opus-4-6`, in place of the short name. The denylist wins over the allowlist: with `opus` on the denylist, `claude-opus-5-6` on the allowlist does not start, and the refusal names the rule.
