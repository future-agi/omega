---
"@omega/cli": patch
---

Fixed: `omega login` with a word that is no vendor now names the command that was meant: `chatgpt`, the name of a model such as `gpt-4o`, `status`, or a pasted key. `omega login --provider groq` names `omega login groq`, and `omega login --provider openai` without a key names the command that asks for one. The exit codes are the same.
