---
"@omega/cli": patch
---

Fixed: `omega logout openai` removes the stored OpenAI key, like `omega auth logout openai`. Before, it said "Not currently logged in to Future AGI AI Gateway." and kept the key, or signed out of the gateway instead. With `--json` it is unchanged.
