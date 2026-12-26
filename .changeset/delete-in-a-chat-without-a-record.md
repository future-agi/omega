---
"@omega/cli": patch
---

Fixed: after `/delete confirm` in a chat that had no saved session yet, the next turns are saved again.

This happened after `/new` on a disk that was full and then had room again. The chat was taken for one that another command or window had deleted, so nothing typed afterwards was saved. It now goes on as a new saved chat.
