---
"@omega/cli": patch
---

Security: with Claude Code, a denylist rule with a short name written out (`sonnet`, `sonnet*`, `anthropic/sonnet`, `claude-code/sonnet`) now blocks every Claude model of that family, also when it is named by its full name (`claude-sonnet-5-5`) or its ID on Bedrock or Vertex AI. When nobody typed a model and the usual or the saved one is blocked by such a rule, Omega starts Claude Code on a permitted model, and a line names it. A broader pattern (`s*`), allowlist rules and other providers do not change.

Upgrade: if your denylist holds a short name and people should keep some models of that family, remove that rule or replace it with the full names of the models to block, such as `claude-opus-4-6`. This matters most when your allowlist has models of that family only: with nothing but `claude-opus-5-6` on the allowlist and `opus` on the denylist, Claude Code no longer starts, and the refusal names the denylist rule. It does not start either when all four short names (`sonnet`, `opus`, `haiku`, `fable`) are on the denylist, unless somebody names a Claude model of another family or the allowlist has one. A command or script that names a blocked model with `--model` needs a permitted one.
