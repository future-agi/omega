---
"@omega/cli": patch
---

Fixed: `/effort high` in `omega chat` now says that the level holds `for this model, until you close this chat`. It said `remembered for this model`, but a chat opened later, also with `--continue`, starts with the default level again. A script that sends `/effort` through a pipe reads the same words as before.
