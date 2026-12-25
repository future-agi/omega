---
"@omega/cli": patch
---

Fixed: signing in with a second account at the same provider says, before the browser opens, that it replaces the first one, and how to keep both: `OMEGA_PROFILE=work omega login openai --oauth` and `OMEGA_PROFILE=work omega chat` use a store of their own. In the shell the same line comes on stderr before an account replaces an API key and before a key replaces an account; an Anthropic key over a Claude account asks first, as before. Nothing asks a question, so scripts run as before.
