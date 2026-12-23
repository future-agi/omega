---
"@omega/memory": patch
---

Fixed: `/dream rollback` and `omega memory dream rollback` work on the memory file that is open, and on no other. When the dream's receipt does not match that file, the rollback is refused with the reason and nothing is changed.

This also applies after a project folder is moved or renamed: move the folder back to roll back a dream from before the move.
