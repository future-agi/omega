---
"@omega/cli": patch
---

Fixed: `omega login openai sk-...` and `omega login openai --api-key sk-...` use the key that was typed. Before, they ignored it and asked for a key, or failed without a terminal. Only a word with the shape of a key is taken: an address, an email, a file or a model name typed there leaves a stored key as it is, and a vendor with another sign-in (`openai-chatgpt`, `github-copilot`, `opencode`, `gitlab`, `azure`, `vertex`) or a local server takes a typed key only after `--api-key`.
