---
"@omega/cli": patch
---

Fixed: a wrong API key for Google Gemini, xAI or Sarvam is now called a wrong key. These vendors answer it with HTTP 400 or 403 instead of 401, so chat said "Message failed" and sent you to `/model`, and `omega login` stored the key with "could not verify". Now chat sends you to `/login`, `omega login` rejects the key, and `omega run` names the variable to set for Google and xAI too.
