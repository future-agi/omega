---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: after Omega had looked at its own status in a message, every later command of that message asked again, also one you had allowed for the chat. A yes or no and a count of tokens (`readsSecrets: false`, `inputTokens: 1200`) were hidden because of their names, and that looked as if a secret had been read. They stay visible now. Numbers, texts and `null` under such a name are still hidden. In the connector counts of `/status` tools, `auth.api_key` is now `auth.with-key`.
