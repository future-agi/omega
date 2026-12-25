---
"@omega/core": patch
"@omega/studio": patch
"@omega/studio-ui": patch
---

Fixed: Studio's "switch to a real model" and the support desk sample use `anthropic:claude-sonnet-5-6` with an Anthropic key. They used Claude Sonnet 4.5, which Anthropic retired on 2026-11-30, so every message failed. A spend budget and the cost report know the price of Claude Sonnet 5.6.
