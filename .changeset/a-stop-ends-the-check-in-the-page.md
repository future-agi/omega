---
"@omega/cli": patch
---

Fixed: Stop on the page of `omega web` also works while Omega is checking its answer. Before, the page went on to say "Checking the answer…" until the model of the check had spoken, and only then took the next message. What stands on the page stays, with the line "You stopped this answer before it was checked." The check also ends when a caller of `/api/chat` or `/api/chat/stream` has gone away.
