---
"@omega/cli": patch
---

Fixed: `omega provider add --openai-compatible https://<host>/v1/chat/completions` stored the address as given, so Omega asked `/v1/chat/completions/chat/completions` and every message failed. The request path at the end is now left off.
