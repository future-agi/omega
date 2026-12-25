---
"@omega/cli": patch
---

Fixed: when the saved key or sign-in of an open chat was removed, the next message said "the AI provider rejected the current credential" although nothing was sent. It now says that the credential was removed, that Omega does not send it, and how to go on.
