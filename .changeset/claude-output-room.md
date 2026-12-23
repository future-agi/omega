---
"@omega/core": patch
---

Fixed: on Anthropic's Messages API, an answer from a model that thinks by default (Claude 5 and later) no longer ends cut or empty because its thinking used up the output limit of 4,096 tokens. Without a `maxTokens` or a thinking setting of yours, the limit for these models is now 32,000 tokens, as it already is with `thinkingEffort`. Your own `maxTokens` stays as you set it, and a request's `maxOutputTokens` between 4,096 and 32,000 is no longer cut to 4,096 on these models.
