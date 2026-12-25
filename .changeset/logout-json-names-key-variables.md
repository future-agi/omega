---
"@omega/cli": patch
---

Fixed: `omega logout --all --json` names a provider in `removed` when only your yes to its key variable was taken back, as `omega logout <provider> --json` does, and both list these variables in `envKeysNoLongerUsed`. With a saved profile, `omega logout <provider>` also takes that yes back in the default home when it removes the key from there.
