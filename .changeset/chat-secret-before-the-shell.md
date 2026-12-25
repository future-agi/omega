---
"@omega/cli": patch
---

Fixed: `/secret <ENV_VAR>` in a full-screen chat that has not started yet, because its provider has no key, stored the value but said that it could not. The chat now says that the value is stored, and its shell gets it when you connect a model in the same chat.
