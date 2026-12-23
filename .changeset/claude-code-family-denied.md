---
"@omega/cli": patch
---

Security: with Claude Code, a denylist rule for a short name (`sonnet`, `*sonnet`, `anthropic/sonnet`, `claude-code/sonnet`) now blocks every Claude model of that family, also when it is named by its full name (`claude-sonnet-5-5`) or its ID on Bedrock or Vertex AI. When nobody typed a model and the usual or the saved one is blocked by such a rule, Omega starts Claude Code on a permitted model, and a line names it. Allowlist rules and other providers do not change.

Upgrade: if your denylist holds a short name and people should keep some models of that family, replace the rule with rules for the models you mean, such as `claude-sonnet-4-6`. This matters most when your allowlist has models of that family only: with nothing but `claude-opus-5-6` on the allowlist and `opus` on the denylist, Claude Code no longer starts at all until you change the denylist rule. A command or script that names a blocked model with `--model` needs a permitted one.
