---
"@omega/cli": patch
---

Added: `omega provider check`, `capabilities` and `catalog` take a provider you added yourself, as in `omega provider check acme/chat-1`. `check` names the address and where the key comes from, and says when the model is not one you listed. `omega provider catalog <name>` says on standard error when there is no provider of that name.
