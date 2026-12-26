---
"@omega/cli": patch
---

Fixed: at a terminal, `omega logout openai` removes the stored OpenAI key, like `omega auth logout openai`. Before, it said "Not currently logged in to Future AGI AI Gateway." and kept the key, or signed out of the gateway instead.
