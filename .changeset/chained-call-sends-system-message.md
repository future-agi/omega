---
"@omega/core": patch
---

Fixed: a call that continues a stored OpenAI response (`responsesChain`, and `responsesChaining` for whole runs) sends every new message. For a model given as text, such as `openai:gpt-4o`, or with `keepsTurnHints`, a system message that stood first among the new ones was left out. The result of a tool with a `format` went out as the result of an ordinary function.
