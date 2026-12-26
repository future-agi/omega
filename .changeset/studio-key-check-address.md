---
"@omega/studio": patch
---

Fixed: a key pasted in Studio is checked at the address your agent uses, also when `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` names a gateway of your own. So a key of that gateway is accepted.
