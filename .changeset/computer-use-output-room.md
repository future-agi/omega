---
"@omega/computer-use-provider": patch
---

Fixed: `runAnthropicComputerUse` no longer ends a run because the model's thinking used up a reply's 4,096 tokens. Without a `maxTokens` of yours, the limit of a reply is now 32,000 tokens; your own `maxTokens` stays as you set it.
