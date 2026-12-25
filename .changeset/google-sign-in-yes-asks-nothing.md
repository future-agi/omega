---
"@omega/cli": patch
---

Fixed: `omega login --google --oauth --yes` no longer asks for an API key on a terminal when no Google OAuth client ID is set. It asks nothing, says how to go on (`--client-id <id>`, `OMEGA_OAUTH_GOOGLE_CLIENT_ID` or `omega login google --api-key`) and exits 2. Without `--yes` it still offers the API key.
