---
"@omega/cli": patch
---

Fixed: when the chat UI crashes, `omega chat` exits with code 1. It could exit with 0, so a script saw success. In full screen the reason and the next step are also printed on the normal screen after the chat closes.
