---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a `thinkingBudget` no longer ends with a 400 on Claude Opus 4.7 and later, Sonnet 5 and later, Haiku 5.5 and Fable 5 and later. These models decide themselves how much to think, so Omega sends adaptive thinking instead and keeps the room for the answer. Use `thinkingEffort` to steer them.
