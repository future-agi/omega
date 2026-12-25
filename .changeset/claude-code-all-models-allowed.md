---
"@omega/cli": patch
---

Changed: an allowlist rule for all of Claude Code, `claude-code:*` or `claude-code/*`, now permits every Claude model there, by its short name (`sonnet`), its full name (`claude-opus-4-1`) or its model ID on Bedrock or Vertex AI (`us.anthropic.claude-opus-5-6-v1:0`), but not by an ARN. Before, it permitted the short names and Omega's usual model. The denylist still comes first, and every other allowlist rule and provider stays as it was.

Upgrade: if your allowlist has `claude-code:*` or `claude-code/*` and people should use only some Claude models, replace it with rules for those models, such as `claude-code/claude-opus-5-6`, or put the others on the denylist.
