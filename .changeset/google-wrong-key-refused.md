---
"@omega/cli": patch
---

Fixed: a wrong or expired Google API key is refused by `omega setup` and `omega login`, and `omega doctor` reports it. Google answers it with HTTP 400, which was read as "could not verify", so the key was stored, setup said "Ready" and the first chat failed.
