---
"@omega/core": patch
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: an address in `OPENAI_BASE_URL` that ends in `/chat/completions` or `/responses` works for your agents, too. The check of a key, and `omega chat`, already took that end off; an `openai:` model of a project added its own path behind it, so the key passed the check and every run got a "not found" from the server. The ACP server, `omega code-worker` and semantic recall read such an address the same way now. A project needs this version of `@omega/core` for it.
