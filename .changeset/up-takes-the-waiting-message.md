---
"@omega/cli": patch
---

Fixed: ↑ in an empty message box showed a copy of a message that waits, so that after a change both the old and the new one were sent. It now takes the last waiting message back into the box, as ⌥↑ does; Enter puts the changed one in its place. When none waits, ↑ goes through the earlier messages as before.
