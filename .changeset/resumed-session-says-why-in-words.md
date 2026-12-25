---
"@omega/cli": patch
---

Fixed: when you resume a chat whose last turn failed at the provider, the chat gives the provider's own sentence, for example "the last turn failed: OAuth access token has been revoked". It showed the raw JSON answer. `--json` gives the same record as before.
