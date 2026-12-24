---
"@omega/cli": patch
---

Fixed: `omega provider openai`, `provider use groq`, `provider check openai`, `provider remove openai` and other near misses name the command that was meant. `provider add --openai-compatible localhost:1234/v1` says that `http://` is missing. The exit codes are the same.
