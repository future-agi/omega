---
"@omega/cli": patch
---

Fixed: a denylist rule that names a Claude Code model by its full ID (`claude-code/claude-sonnet-5-5`) now also counts when the model is picked by its short name (`sonnet`), in chat, in `omega setup` and in every other command that checks the rules. A rule under Anthropic's name (`anthropic/sonnet`) also counts when the model is typed as `claude-code/sonnet`.
