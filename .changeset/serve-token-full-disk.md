---
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: when the disk is full, `omega serve token` and `omega serve --create-token-file` no longer leave an empty token file behind. Every later start refused that file ("does not hold a token") until somebody deleted it. The command still ends with the disk's error, and the next one writes a new token.
