---
"@omega/cli": patch
---

Changed: `omega setup` begins with the newest model that the key's own list has. It used to begin with an old one, `gpt-4o`, when `OPENAI_BASE_URL` names another address.
